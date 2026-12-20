//! The Voidwire Msg gateway (spec 7).
//!
//! ```text
//! voidwire-msg serve    [--config FILE]   run the gateway
//! voidwire-msg migrate  [--config FILE]   apply database migrations and exit
//! voidwire-msg keygen                     print a new Ed25519 sealer key and its address
//! voidwire-msg mint-cap [--config FILE]   mint a GatewayCap with the sealer key
//! voidwire-msg info     [--config FILE]   show the sealer address, balance and cap
//! voidwire-msg healthcheck                GET /health on $VOIDWIRE_MSG_HEALTH_ADDR (127.0.0.1:$PORT, or :8080)
//! ```
//!
//! The config file defaults to $VOIDWIRE_MSG_CONFIG, then config/dev.toml. A
//! `.env` file in the working directory is read first, as in
//! template-rust-stack-api; see `.env.example`.

mod api;
mod app;
mod auth;
mod config;
mod db;
mod epoch;
mod error;
mod feed;
mod ingest;
mod limits;
mod metrics;
mod multipart;
mod observability;
mod ous;
mod proof;
mod sealer;
mod stake;
mod stream;
mod threads;

use app::{App, AppState};
use std::sync::Arc;
use std::time::Duration;
use voidwire_msg_chain::gateway::GatewayChain;
use voidwire_msg_chain::keys::{Ed25519Signer, Signer};
use voidwire_msg_protocol::encoding::hex0x;

const USAGE: &str =
    "usage: voidwire-msg <serve|migrate|keygen|mint-cap|info|healthcheck> [--config FILE]";

fn config_path(args: &[String]) -> String {
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if a == "--config" || a == "-c" {
            if let Some(p) = it.next() {
                return p.clone();
            }
        } else if let Some(p) = a.strip_prefix("--config=") {
            return p.to_string();
        }
    }
    std::env::var("VOIDWIRE_MSG_CONFIG")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "config/dev.toml".into())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(cmd) = args.first().cloned() else {
        eprintln!("{USAGE}");
        std::process::exit(2);
    };
    dotenvy::dotenv().ok();
    if cmd == "healthcheck" {
        std::process::exit(healthcheck());
    }
    observability::init_tracing();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let result = rt.block_on(async move {
        match cmd.as_str() {
            "serve" => serve(config::load(&config_path(&args))?).await,
            "migrate" => {
                let cfg = config::load(&config_path(&args))?;
                db::Db::new(&cfg.database_url, 1).migrate().await
            }
            "keygen" => {
                let k = Ed25519Signer::generate();
                println!("address: {}\nprivate key: {}", hex0x(&k.address()), k.to_suiprivkey());
                eprintln!("Keep the private key secret. Pass it as VOIDWIRE_MSG_SEALER_KEY, or put it in [sui] sealer_key_file.");
                Ok(())
            }
            "mint-cap" => mint_cap(config_path(&args)).await,
            "info" => info(config_path(&args)).await,
            "-h" | "--help" | "help" => {
                println!("{USAGE}");
                Ok(())
            }
            other => Err(format!("unknown command {other:?}\n{USAGE}")),
        }
    });
    if let Err(e) = result {
        tracing::error!("{e}");
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

/// For container health checks: the runtime image has no curl.
fn healthcheck() -> i32 {
    use std::io::{Read, Write};
    let port = std::env::var("PORT")
        .ok()
        .filter(|p| !p.is_empty())
        .unwrap_or_else(|| "8080".into());
    let addr =
        std::env::var("VOIDWIRE_MSG_HEALTH_ADDR").unwrap_or_else(|_| format!("127.0.0.1:{port}"));
    let Ok(sock) = addr.parse() else { return 2 };
    let Ok(mut s) = std::net::TcpStream::connect_timeout(&sock, Duration::from_secs(2)) else {
        return 1;
    };
    let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
    if s.write_all(b"GET /health HTTP/1.0\r\nHost: localhost\r\n\r\n")
        .is_err()
    {
        return 1;
    }
    let mut buf = [0u8; 12];
    match s.read_exact(&mut buf) {
        Ok(()) if buf.starts_with(b"HTTP/1.") && &buf[9..12] == b"200" => 0,
        _ => 1,
    }
}

async fn serve(cfg: config::Settings) -> Result<(), String> {
    tracing::info!("{cfg}");
    let listen = cfg.raw.http.listen.clone();
    let app: AppState = Arc::new(App::new(cfg));
    app.db.migrate().await?;
    // Unanchored dev data belongs to no chain.
    let chain = if app.cfg.unanchored() {
        "unanchored".to_string()
    } else {
        app.sui
            .chain_identifier()
            .await
            .map_err(|e| format!("reading the chain identifier: {e}"))?
    };
    app.db
        .check_identity(
            &chain,
            &app.cfg.gateway_id,
            &app.cfg.original_package_id,
            app.cfg.raw.dev.reset_on_new_chain,
        )
        .await?;

    tokio::spawn(feed::pump(app.clone()));
    tokio::spawn(proof::run(app.clone()));
    if app.cfg.has_role("seal") {
        tokio::spawn(sealer::run(app.clone()));
    }
    let pruner = app.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(600)).await;
            if let Err(e) = feed::prune(&pruner).await {
                tracing::warn!("pruning the feed: {}", db::describe(&e));
            }
            if let Err(e) = sealer::prune(&pruner).await {
                tracing::warn!("pruning sealed data: {}", db::describe(&e));
            }
        }
    });

    let listener = tokio::net::TcpListener::bind(&listen)
        .await
        .map_err(|e| format!("binding {listen}: {e}"))?;
    tracing::info!("listening on {listen}");
    axum::serve(listener, api::router(app))
        .with_graceful_shutdown(shutdown())
        .await
        .map_err(|e| e.to_string())
}

async fn shutdown() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = term => {}
    }
    tracing::info!("shutting down");
}

fn signer_and_sui(
    path: &str,
) -> Result<
    (
        config::Settings,
        Arc<Ed25519Signer>,
        voidwire_msg_chain::graphql::Sui,
    ),
    String,
> {
    // mint-cap and info run before a gateway ID exists.
    let cfg = config::load_opts(path, false)?;
    let key = cfg
        .sealer_key
        .as_deref()
        .ok_or("no sealer key: set VOIDWIRE_MSG_SEALER_KEY or [sui] sealer_key_file")?;
    let signer = Arc::new(Ed25519Signer::parse(key).map_err(|e| format!("sealer key: {e}"))?);
    let sui = voidwire_msg_chain::graphql::Sui::new(cfg.raw.sui.graphql_url.clone());
    Ok((cfg, signer, sui))
}

async fn mint_cap(path: String) -> Result<(), String> {
    let (cfg, signer, sui) = signer_and_sui(&path)?;
    if cfg.package_id == [0; 32] {
        return Err("gateway.package_id is required to mint (or VOIDWIRE_MSG_DEPLOYMENT)".into());
    }
    let address = signer.address();
    let chain = GatewayChain::new(sui, signer, cfg.package_id, cfg.raw.sui.gas_budget);
    let (cap, digest) = chain.mint_cap().await.map_err(|e| e.to_string())?;
    println!(
        "gateway_id: {}\nowner: {}\ntransaction: {digest}",
        hex0x(&cap),
        hex0x(&address)
    );
    eprintln!(
        "Set gateway.gateway_id (or the deployment file's gateway_cap_id) to the gateway_id above."
    );
    Ok(())
}

async fn info(path: String) -> Result<(), String> {
    let (cfg, signer, sui) = signer_and_sui(&path)?;
    let address = signer.address();
    let balance = sui.sui_balance(&address).await.map_err(|e| e.to_string())?;
    println!(
        "network: {} ({})",
        cfg.raw.gateway.network,
        sui.chain_identifier().await.unwrap_or_default()
    );
    println!(
        "sealer: {}\nbalance: {} MIST ({:.4} SUI)",
        hex0x(&address),
        balance,
        balance as f64 / 1e9
    );
    if cfg.gateway_id != [0; 32] {
        let chain = GatewayChain::new(sui.clone(), signer, cfg.package_id, cfg.raw.sui.gas_budget);
        match chain.read_cap(&cfg.gateway_id).await {
            Ok(cap) => println!(
                "gateway: {}\nquilt_seq: {}\nhead: {}\ndirectory: {}",
                hex0x(&cap.id),
                cap.quilt_seq,
                cap.head
                    .map(|h| voidwire_msg_protocol::encoding::b64url(&h))
                    .unwrap_or_else(|| "none".into()),
                cap.directory
                    .map(|h| voidwire_msg_protocol::encoding::b64url(&h))
                    .unwrap_or_else(|| "none".into()),
            ),
            Err(e) => println!("gateway {}: {e}", hex0x(&cfg.gateway_id)),
        }
    }
    Ok(())
}
