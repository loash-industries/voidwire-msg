# What users see

This page lists the messaging experiences a user has in an app built on Voidwire Msg, for conversations tied to their own address and to the Armature OUs they belong to. Each section says what the user does, what they see, and what happens underneath. Numbers in brackets point at sections of the [spec](../spec/voidwire-msg-spec.md), Draft v0.5.

> **Target experience, not current behavior.** This page describes the finished v1. Today, on testnet:
>
> - **Gas.** No gateway sponsors transactions yet (`/v1/sponsor` isn't built), so thread changes are paid in testnet SUI by the user's own wallet.
> - **Conversation list.** There's no indexer, so an app keeps its own list of conversations.
> - **Public gateway.** It runs in dev mode, without on-chain anchoring.
>
> The [demo dapp](../examples/dapp/README.md) shows sending, reading, attachments and membership as they work now.

## Three kinds of conversation

| Kind | Who's in it | How access is decided |
|---|---|---|
| Direct message or group | A list of addresses kept on the Thread object | The user's address is in that list (6.1) |
| OU channel | Every governance member of one Armature OU | `ou::is_governance_member`, checked live each time a key is requested (6.1) |
| Community | A list of addresses, plus the boards of up to 8 Armature OUs | The user's address is in the list, or they're on an attached OU's board right now. Admins choose the addresses and the OUs (6.1) |

A user can be in any number of each. OU channels only work for board-governed OUs. A staked OU can't have one yet, because `is_governance_member` is always false there. Thread scopes can be added in package upgrades, and the planned next one covers OUs governed by delegated voting, where anyone whose voting power meets the OU's threshold is a member (6.1).

## 1. Signing in

- The user connects a wallet and approves one signature. It authorizes a Seal session key, which both unlocks conversation keys and signs the user's messages to gateways (5.2, 8.3).
- After that the app signs every message with the session key, so there's no prompt per message.
- Seal limits how long that session lasts, currently 30 minutes, so the app asks for one signature again when it runs out. An app that would rather prompt less can use a longer Voidwire Msg session of up to 7 days for gateways, at the cost of a separate prompt when it needs a conversation key it hasn't cached.
- The same session works with every gateway, so a user whose conversations live on different gateways still signs in once.
- The user never needs SUI or WAL. Each conversation's gateway pays for storage, and a gateway sponsors every transaction the user makes (7.4).
- When the session runs out, the app asks for a new signature. Gateways turn away anything signed with an expired session.
- zkLogin wallets, such as EVE Vault and Slush, sign in the same way, with one prompt. Their session also ends when the wallet's own login does, and the wallet asks the user to log in again then anyway. Each wallet sets how long its login lasts, up to 30 Sui epochs. Signing in late in the login's last epoch gives a short session, minutes at worst. Rarely, a session ends early because the login provider retired the key behind it (5.2).

## 2. The conversation list

The user sees one list with:

- every DM and group where their address is a member
- every channel scoped to an OU where they're a governance member

The app gets the list from the indexer, which follows Thread objects and membership changes on Sui ([consuming.md](consuming.md#request-2-everything-a-user-can-read)). When someone adds the user to a new conversation, it appears as soon as that transaction lands.

After time away, the app finds conversations with new activity by testing each new quilt's filter for the user's conversations, their address and their OUs (5.7). It then loads only the quilts that match.

Unread counts come from comparing the newest sequence number in each conversation with the last one the user read. Mentions of the user's address, or of an OU they're in, can be badged once the app decrypts the new messages. Gateways can't see mentions, because they're inside the encrypted message.

## 3. Reading a conversation

- Opening a conversation shows the newest 50 messages. Scrolling up loads earlier pages (8.2). Recent pages come from the conversation's gateway, or from any other gateway the app prefers. Older ones come from Walrus, through an indexer or straight from the chain. Every gateway publishes the messages it accepts on a public feed, so any gateway that follows it shows the newest messages too.
- New messages arrive live over a WebSocket while the app is open.
- Each message shows its sender's address, its time and the message it replies to. Before showing anything, the app checks the sender's signature and their session, that the gateway that accepted the message is the one the conversation named at the time and, once it's stored, that the same gateway announced it on Sui, and that the sender was a member when the gateway received the message (8.2). The time the gateway gives is checked against the time the message was announced on Sui, so a gateway can't backdate a message by more than a day (5.5).
- Messages are ordered by the gateway's sequence number, within each stretch of time the conversation spent on one gateway. If one is missing, the app shows a marker in its place, for example "1 message missing" between 41 and 43 (5.5).
- New members can read the whole history from before they joined (6.1).
- Messages from zkLogin senders may show as verifying for a moment the first time they load. The app checks them against Sui's history for the epoch they were sent in, once per sender login per epoch, then caches the answer (5.2).
- History goes back as far as storage lasts. That's one year by default, longer if the operator renews (7.6).

## 4. Sending a message

In v1 a user can send:

- text, plain or markdown
- a reply to another message in the same conversation. Which message it replies to is public, so any gateway can show the conversation's reply structure and load one reply chain on its own, but the text and files stay private (5.2)
- mentions of addresses and OUs
- file attachments (section 5)

A message passes through four states, and the app can show each one (4.1).

| State | What it means | What the user might see |
|---|---|---|
| Queued | Saved in the device's outbox. Survives going offline or closing the app | Sending |
| Accepted | The conversation's gateway gave it a place in the conversation and published it on its feed, which reaches every member online. The place is provisional until it's stored | Sent |
| Sealed | Stored on Walrus and announced on Sui. Readable without any gateway | Stored |
| Expired | Its storage period has ended | Gone from history |

- Sealing can take up to 12 hours when traffic is low, because a quilt waits until it's full or 12 hours old (7.3). Other members see the message as soon as it's accepted, so the wait only delays the "stored" mark.
- Retries are automatic and safe. A resend reuses the same message ID, so it never shows up twice (8.1).
- If a message still isn't sealed 12 hours after acceptance, plus a grace period, the app warns the user and resubmits it. There's no signed proof that the gateway took it, so if it keeps happening the fix is to move the conversation to another gateway.
- Each gateway sets its own limits. On the public gateway an address can send up to 30 messages a minute, 500 messages a day and 5 MB a day, and 16 KiB per message once encrypted, not counting files. The 5 MB covers messages and files together. A 1,800-character message uses about 1.4 KB. Apps with an API key get larger limits, and on a busy day the public gateway may turn away free traffic from new addresses first (7.7).
- On an OU channel, if a board member has been removed since the channel's key was made, the app rotates the key before sending. That's a sponsored Sui transaction, so the wallet asks the user to approve it, but it costs them nothing (5.4, 8.3).

## 5. Attachments

- A message and its files fit in 5 MB together by default (5.10). On the public gateway that's also the whole day's allowance for one address, so one full-size file uses a day's quota (7.7).
- Recipients see each file's name, type and size, which travel inside the encrypted message. The file downloads when they open it. The gateway and the public only see how many chunks there are and how big they are.
- Until the message is sealed, the file comes from the conversation's gateway. After that it comes from Walrus. Either way the app checks every chunk and the whole file, so a damaged or swapped file fails instead of opening.
- Files download in 4 MiB pieces, so at the default limit a file is at most two pieces.
- Forwarding a file to another conversation means uploading it again in v1.

## 6. Starting and managing conversations

| Action | Who can do it | What happens |
|---|---|---|
| Start a DM or group | Anyone | Creates a Thread with the chosen addresses, homed on the public gateway or one whose URL the creator enters. The creator is an admin, and in a DM both people are |
| Start an OU channel | A governance member of the OU | Creates a Thread scoped to the OU. Its members are the OU's governance members |
| Start a community | Anyone | Creates a Thread with chosen addresses and up to 8 OUs, whose boards are members too. Admins can attach and detach OUs later; detaching rotates the key |
| Add people to a DM or group | An admin | They can read the whole history straight away |
| Remove people from a DM or group | An admin | The key rotates in the same transaction. They can no longer open the conversation, history included |
| Leave a DM or group | Any member | They can no longer open the conversation, history included. The next person to send makes a new key first, which is one more sponsored transaction for them (5.4) |
| Make someone an admin, or stop them being one | An admin | A conversation always keeps at least one admin while it has members |
| Move a conversation to another gateway | An admin. For an OU channel, any governance member | New messages go to the new gateway. History stays where it is and still loads (section 11) |

Each action is one Sui transaction a gateway sponsors. The wallet asks for approval, but the user pays nothing. Quotas on creating threads and a daily sponsorship cap apply. The public gateway sponsors only addresses that pass a simple check, such as some on-chain history or membership of an OU or tribe. Others pay a little SUI themselves, or use an app with its own gateway (7.4, 7.7).

In a DM both people are admins, so either can move the conversation. Either can also remove the other, who then can't open it any more.

Anything a removed member's device already decrypted and saved stays with them. Rotation only protects messages sent after they left (9).

## 7. When the user's OU membership changes

- **Joining an OU's board:** every channel scoped to that OU appears in the user's list, with its full history. Nobody has to add them, because Seal checks OU membership live (6.1).
- **Leaving or being removed from the board:** Armature advances the OU's encrypt epoch. Seal stops releasing the channel's keys to the user, so the app can't open those channels, history included. The next message anyone sends there rotates the key first, so a key the user kept doesn't unlock anything new (5.4).
- What the user already downloaded and decrypted stays on their device.

## 8. Syncing everything

On a new device, or to make a backup, the app can pull every message the user can read:

1. It lists the user's DMs and groups, plus the channels of every OU where they're a governance member.
2. It asks Seal for all of their keys in one batch.
3. It downloads those conversations' messages from Walrus. For a big sync it fetches whole quilts instead of one message at a time.
4. It checks, decrypts and decompresses each message and saves it on the device.

[consuming.md](consuming.md#request-2-everything-a-user-can-read) draws this as a sequence diagram. The same sync works with every gateway offline, by rebuilding each conversation from Sui and Walrus alone (5.11). That's slower, but it doesn't depend on anyone's database. Messages that were accepted but not yet sealed live on the conversation's gateway and on any gateway that follows its feed, so a sync can only miss them if all of those are down.

## 9. What others can see

| Who | Can see | Can't see |
|---|---|---|
| Other members | Everything in the conversation | |
| The conversation's gateway operator | Who sends to which conversation and when, the member list, IP addresses and sizes | Message text, file names or file contents |
| Other gateways | The same as anyone else | Message text, file names or file contents |
| Anyone else | The sender, conversation ID and time of each message as soon as it's accepted, sizes, and whether an address or OU appears in a given quilt | Message text, file names or file contents |
| A removed member | Messages they decrypted, or whose keys they kept, before removal | Anything sent after they left |

Anyone can also see which login provider a zkLogin sender uses, such as EVE Frontier or Google, in every message they send. Nobody can see the account (5.2).

Messages can't be edited or deleted in v1. They stay on Walrus until their storage period ends.

## 10. When something goes wrong

| Situation | What the user sees |
|---|---|
| A message uses a kind the app doesn't know | A placeholder in its place asking them to update the app (5.9) |
| A message fails its signature or gateway check | It isn't shown as a normal message. The app marks it as failed |
| The sender wasn't a member when it was received | The app marks it as from a non-member |
| The app can't check a message's zkLogin sender, because no source of Sui's history answers for that epoch | The message shows, marked as unverified. The app says it couldn't check the sender, not that the message failed (5.2) |
| The conversation's gateway doesn't take zkLogin wallets yet | Sending and reading through that gateway fail with the gateway named. Stored history still loads from Walrus. Admins get a way to move the conversation (5.2) |
| A zkLogin session ends early, because the login provider retired the key behind it | A prompt to sign in again. Unsent messages wait in the outbox (5.2) |
| The conversation's gateway is one the app has no address for | A prompt to enter the gateway's URL |
| A message is missing from the sequence | A "message missing" marker in its place |
| The session has expired | A prompt to sign in again |
| Too many messages or bytes today | An error saying to try again later |
| The gateway needs a paid plan or API key | An error from the app saying the conversation's gateway needs payment, with a way to move the conversation if they're an admin |
| The conversation moved to another gateway while they were sending | Nothing. The app re-sends to the new gateway |
| The conversation's gateway has shut down | Sending fails. Admins get a way to move the conversation. Others see who to ask |
| A message or file is too big | An error when they try to send it |
| A message isn't stored after 12 hours | A warning, and the app resubmits it |
| The key rotated while they were sending | Nothing. The app fetches the new key and sends again |
| Someone left, and the conversation needs a new key | A wallet prompt for one sponsored transaction, then their message sends |
| They were removed from the conversation | The conversation won't open |
| History older than the storage period | The conversation starts at the oldest message still stored |

## 11. Gateways

A gateway is the service that accepts a conversation's messages, sends them live and stores them on Walrus. Anyone can run one, and they all follow the same protocol. Most users never see the word. They see it when:

- **Starting a conversation.** It goes on the free public gateway unless the user enters another gateway's URL. Nothing on chain lists gateways, so a URL is how users pick one.
- **Reading.** Reading never depends on the conversation's gateway. Any gateway, indexer or the app itself can load history, and any gateway that follows the conversation's gateway's feed shows new messages live. The conversation's gateway only matters for sending.
- **A gateway charges.** Some gateways charge apps or users for API use in compute units. The public gateway is free, with lower limits. Reading history from Walrus never goes through a gateway, so nobody pays to read their own messages (7.7).
- **A conversation moves.** An admin can move a conversation to another gateway, for example to get higher limits. Members' apps switch on their own. Messages from before the move stay where they were and keep loading, and the order stays correct (5.12).
- **Storage renewal.** The gateway renews stored messages as its policy says. Users never renew anything. Some gateways sell longer storage (7.6).
- **A gateway shuts down.** Nothing on chain marks it. Sending fails, and an admin moves the conversation. Its stored history stays readable until its storage runs out (7.6).

## Not in v1

- Editing, deleting and reacting to messages. The message kinds are reserved for phase 2 (5.3).
- Conversation names and topics. `ThreadMeta` is reserved for phase 2.
- Hiding from the public who talks to whom, or which message replies to which. Private threads are phase 2.
- Forwarding an attachment without uploading it again.

## Gaps this list turns up

1. **Conversation names.** v1 has nowhere to store a name. An OU can have several channels, so the list can't tell them apart. Moving `ThreadMeta` (kind 5) into v1 would fix that. Until then the SDK's `label` is an app-side name that never goes on chain, so other members' apps don't see it.
2. **Notifications while the app is closed.** A gateway only pushes over a WebSocket while the app is open. There's no push notification path, and the gateway can't see mentions to trigger one.
3. **Read position across devices.** Unread counts and the last-read point live on each device. Nothing syncs them.
4. **OU channels only cover board-governed OUs** until a delegated-voting scope is added (6.1).

An earlier gap, that anyone could create a channel scoped to any OU, is closed: `create_ou` requires the caller to be on the OU's board.
