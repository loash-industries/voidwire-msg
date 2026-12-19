# Quilt Relay demo dapp

A React app on the TypeScript SDK (`sdk/ts`). It holds two burner wallets, Burner A and Burner B, behind an account switcher in the top-right corner. Both stay signed in and subscribed, so when one account posts, the other's unread count on the switcher goes up live.

Channels work like forum communities:

| In the app | In the protocol |
|---|---|
| Community (`q/general`) | A Thread object, with its members and key |
| Post | A root message, with no `reply_to`. Its title is the first line, `# Title` |
| Comment | A message whose `reply_to` is the post |
| Reply to a comment | A message whose `reply_to` is that comment |

`reply_to` is public in the signed envelope, so a community you can't decrypt still shows its posts, authors, times and comment counts.

## Run it

From the repo root:

```sh
npm install
npm run mock-gateway        # SDK mock gateway on :8080, or: docker compose up (Rust gateway on :8080)
npm run dapp                # http://localhost:5173
```

Then:

1. Click **Log in as Burner A**, then switch to Burner B with the account menu (top right) and log in there too. Each wallet signs one delegation for a session key. The menu also holds each burner's wallet (address, balance, faucet link), its session ("What the wallet signed" shows the exact text) and message signing.
2. Click **Set up demo communities**. This creates `q/general` (A and B are members) and `q/council` (only a third "seeder" account is a member), with posts, nested comments and attachments.
3. Use the sidebar to switch between communities. `q/council` shows 🔒 and its posts stay encrypted.
4. Create a post with a file, comment on it, and reply to a comment. The other account gets each one over the WebSocket stream, already decrypted and decompressed: its unread count shows on the switcher, and switching shows the new messages. Each account keeps its own place (community, open post) across switches.
5. **Download and decrypt** fetches an attachment's chunks and checks them against the signed envelope. Images and text files preview inline.

Each mode remembers its own gateway, and switching modes switches to it. The defaults are `http://localhost:8080` for dev (`VITE_GATEWAY_URL`) and `http://localhost:8082` for testnet (`VITE_TESTNET_GATEWAY_URL`). Type another into the header field. The gateway badge turns amber when the gateway doesn't fit the mode, for example a dev gateway in testnet mode.

### Test build

`npm run dapp:build:test` builds `examples/dapp/dist` against the hosted dev gateway, `https://msg.voidwire.xyz`. That gateway is unanchored, so it is dev mode's default; testnet mode keeps `http://localhost:8082`. The URL is in `examples/dapp/.env.test`. Serve the build with `npm run preview -w @quilt-relay/dapp` (http://localhost:4173) or any static host. Search through voidwire.xyz needs the Vite dev server, so it doesn't work in a build. A browser that already saved a gateway for this origin keeps using it; type the new one into the header field.

## Access: people and orgs

A community can be open to listed addresses and to the boards of up to 8 Armature orgs at once (a `members-ou` thread, spec 6.1). Org boards are checked live: someone who joins an attached org's board can read straight away, and someone who leaves it loses access, after which the next sender changes the key.

- **Search.** Create community → Access searches people and orgs by partial name through [voidwire.xyz](https://voidwire.xyz). A person adds their wallet address; an org adds its ID. A pasted `0x…` ID can be added as either. Each org is checked on chain before it can be attached: it must be an OU of the deployment's Armature package, and the chip says whether you're on its board.
- **Manage.** A community's header has an **Access** panel listing its addresses and org boards. Admins can add or remove both. Adding doesn't change the key, so new members read the history. Removing changes the key in the same transaction.
- **Modes.** Orgs need testnet mode, since their boards are on chain. Dev mode takes addresses only. A community's access type is fixed when it's created: one created without orgs takes addresses only.

Search needs a voidwire API key in `examples/dapp/.env.local` (git-ignored):

```sh
VOIDWIRE_KEY=...
```

The Vite dev server answers `/voidwire/search?q=…` and adds the key itself, so the key never reaches the browser. Names found by search are kept in this browser and label bylines and access lists.

## Modes

- **Dev** (default). Works with any gateway in unanchored mode: the Rust gateway's dev config, or the SDK mock. Thread keys are kept in this browser's localStorage and handed out only to members. That simulates Seal, so access control is only as strong as the browser. Signing, encryption, compression, the gateway API and the stream are all real.
- **Testnet**. Turns on when `deploy/testnet/deployment.json` exists. Start its gateway with `docker compose --profile testnet up -d relay-testnet` (on :8082). Communities are Thread objects on Sui testnet, keys go through Seal, and login signs Seal's session message, which doubles as the gateway delegation. Burners need testnet SUI for gas: each wallet card links to the faucet with the address filled in. Seeding needs about 0.15 SUI on Burner A, because A also funds the seeder.

Burner keys are kept in localStorage under `quilt-demo/burner/*`. **Burner options → Replace with a new key** in the account menu discards one.

## Files

- `src/useAccount.ts`: one burner. Wallet, session, a live subscription to every community (for unread counts while it's off screen), and each community's access check and history, read only when it is first opened on screen
- `src/components/AccountMenu.tsx`: the switcher, with the active burner's wallet, session and signing cards
- `src/components/AccessPicker.tsx`, `src/components/AccessPanel.tsx`: choosing people and orgs, and a community's access panel
- `src/voidwire.ts`: entity search and the local name book
- `src/posts.ts`: builds posts and comment trees from `reply_to`
- `src/seed.ts`: the demo communities
- `src/quilt.ts`: SDK client setup for each mode, with zstd through WASM
- `src/components/`: the UI
