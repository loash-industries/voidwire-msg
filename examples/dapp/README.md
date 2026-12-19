# Demo dapp

A forum-style React app built on the TypeScript SDK ([`sdk/ts`](../../sdk/ts)). It's the quickest way to see Voidwire Msg working, and a reference for wiring the SDK into a real UI.

It holds two burner wallets, **Burner A** and **Burner B**, behind an account switcher in the top-right corner. Both stay signed in and subscribed, so when one posts, the other's unread count goes up live.

Communities map onto the protocol like this:

| In the app | In the protocol |
|---|---|
| Community (`q/general`) | A thread, with its members and key |
| Post | A root message, with no `reply_to`. Its first line, `# Title`, is the title |
| Comment | A message whose `reply_to` is the post |
| Reply to a comment | A message whose `reply_to` is that comment |

`reply_to` is public in the signed envelope. So a community you can't decrypt still shows its posts, authors, times and comment counts, but not their content.

## Run it

From the repo root:

```sh
npm install
npm run mock-gateway        # terminal 1: in-memory gateway on :8080
npm run dapp                # terminal 2: http://localhost:5173
```

Instead of the mock, you can use the Rust gateway (`docker compose -f crates/server/compose.yml up -d`, also on :8080) or the hosted dev gateway. To use the hosted one, type `https://msg.voidwire.xyz` into the gateway field in the header.

## Try it

1. **Log in both burners.** Click **Log in as Burner A**. Then switch to Burner B in the account menu (top right) and log in there too. Each wallet signs one delegation for a session key. **What the wallet signed** in the menu shows the exact text.
2. **Seed some data.** Click **Set up demo communities**. This creates `q/general`, where A and B are members, and `q/council`, where only a third "seeder" account is a member. Both get posts, nested comments and attachments.
3. **Browse.** Switch communities from the sidebar. `q/council` shows 🔒, and its posts stay encrypted.
4. **Post.** Create a post with a file, comment on it and reply to a comment. The other burner receives each one over the WebSocket, already decrypted: its unread count shows on the switcher. Each burner keeps its own place across switches.
5. **Download.** **Download and decrypt** fetches an attachment's chunks and checks them against the signed envelope. Images and text files preview inline.

## Modes

| | Dev (default) | Testnet |
|---|---|---|
| Gateway | Any unanchored gateway: the mock, the Rust dev config, or `https://msg.voidwire.xyz` | An anchored testnet gateway, by default `docker compose --profile testnet up -d relay-testnet` on :8082 |
| Communities | Kept in this browser's `localStorage` | Thread objects on Sui testnet |
| Keys | Kept in `localStorage` and handed only to members. This simulates Seal, so access control is only as strong as the browser | Encrypted with Seal. Logging in signs Seal's session message, which also serves as the gateway delegation |
| Gas | None | Burners need testnet SUI. Each wallet card links to the faucet. Seeding needs about 0.15 SUI on Burner A, which also funds the seeder |
| Available | Always | When `deploy/testnet/deployment.json` exists |

Signing, encryption, compression, the gateway API and the stream are real in both modes.

Each mode remembers its own gateway URL. The defaults are:

- dev: `http://localhost:8080`, set by `VITE_GATEWAY_URL`;
- testnet: `http://localhost:8082`, set by `VITE_TESTNET_GATEWAY_URL`.

Type another URL into the header field to change it. The gateway badge turns amber when the gateway doesn't fit the mode, for example a dev gateway in testnet mode.

Burner keys live in `localStorage` under `quilt-demo/burner/*`. To discard one, use **Burner options → Replace with a new key** in the account menu.

## Access: people and orgs

In testnet mode, a community can be open to listed addresses and to the boards of up to 8 Armature orgs (a `members-ou` thread, spec 6.1). Org boards are checked live:

- Someone who joins an attached org's board can read straight away.
- Someone who leaves loses access, and the next sender changes the key.

Dev mode takes addresses only. A community's access type is fixed when it's created.

- **Adding people and orgs.** When creating a community, the access picker takes pasted `0x…` IDs. A pasted ID can be added as a person (wallet address) or as an org. Each org is checked on chain first: it must be an OU of the deployment's Armature package, and its chip says whether you're on its board.
- **Searching by name (optional).** The picker can also search people and orgs by partial name through [voidwire.xyz](https://voidwire.xyz). This needs an API key in `examples/dapp/.env.local`, which is git-ignored:

  ```sh
  VOIDWIRE_KEY=...
  ```

  The Vite dev server proxies `/voidwire/search` and adds the key itself, so the key never reaches the browser. Search therefore works only under `npm run dapp`, not in a static build. Names found by search are kept in the browser and label bylines and access lists.
- **Managing access.** The **Access** panel in a community's header lists its addresses and org boards, and admins can add or remove both. Adding doesn't change the key, so new members can read the history. Removing changes the key in the same transaction.

## Build

```sh
npm run dapp:build          # examples/dapp/dist, dev mode against http://localhost:8080
npm run dapp:build:test     # the same, against https://msg.voidwire.xyz
npm run preview -w @voidwire/msg-dapp   # serve dist on http://localhost:4173
```

The test build reads its gateway URL from `examples/dapp/.env.test`. `VITE_*` values are compiled into the public bundle, so never put a secret in them.

A browser that already saved a gateway for an origin keeps using it. Type the new URL into the header field to switch.

## Files

| Path | Contents |
|---|---|
| `src/quilt.ts` | SDK client setup for each mode, with zstd through WASM. Start here to see how the SDK is wired |
| `src/useAccount.ts` | One burner: wallet, session, a live subscription to every community, and each community's access check and history |
| `src/posts.ts` | Builds posts and comment trees from `reply_to` |
| `src/seed.ts` | The demo communities |
| `src/config.ts` | Modes, gateway defaults and the testnet deployment |
| `src/accounts.ts` | Burner keys and the Sui client |
| `src/voidwire.ts` | Name search and the local name book |
| `src/components/` | The UI. `AccountMenu.tsx` is the switcher; `AccessPicker.tsx` and `AccessPanel.tsx` handle access |
| `vite.config.ts` | Vite config and the search proxy |
