# What users see

This page lists the messaging experiences a user has in an app built on Quilt Relay, for conversations tied to their own address and to the Armature OUs they belong to. Each section says what the user does, what they see, and what happens underneath. Numbers in brackets point at sections of the [spec](../spec/quilt-relay-spec.md), Draft v0.2.

## Two kinds of conversation

| Kind | Who's in it | How access is decided |
|---|---|---|
| Direct message or group | A list of addresses kept on the Thread object | The user's address is in that list (6.1) |
| OU channel | Every governance member of one Armature OU | `ou::is_governance_member`, checked live each time a key is requested (6.1) |

A user can be in any number of both. OU channels only work for board-governed OUs. A staked OU can't have one, because `is_governance_member` is always false there (open question 10).

## 1. Signing in

- The user connects a wallet and signs one readable message:

  ```
  Quilt Relay session
  Address: <their address>
  Session key: <new session key>
  Expires: <24 hours from now>
  ```

- After that the app signs every message with the session key, so there's no prompt per message. A session lasts 24 hours by default and at most 7 days (5.2).
- Today there's a second prompt, for the Seal session key that unlocks conversation keys. Getting this down to one prompt is open question 3.
- The user never needs SUI or WAL. The relay pays for storage and sponsors every transaction the user makes (7.4).
- When the session runs out, the app asks for a new signature. The relay turns away anything signed with an expired session.

## 2. The conversation list

The user sees one list with:

- every DM and group where their address is a member
- every channel scoped to an OU where they're a governance member

The app gets the list from the indexer, which follows Thread objects and membership changes on Sui ([consuming.md](consuming.md#request-2-everything-a-user-can-read)). When someone adds the user to a new conversation, it appears as soon as that transaction lands.

After time away, the app finds conversations with new activity by testing each new quilt's filter for the user's conversations, their address and their OUs (5.7). It then loads only the quilts that match.

Unread counts come from comparing the newest sequence number in each conversation with the last one the user read. Mentions of the user's address, or of an OU they're in, can be badged once the app decrypts the new messages. The relay can't see mentions, because they're inside the encrypted message.

## 3. Reading a conversation

- Opening a conversation shows the newest 50 messages. Scrolling up loads earlier pages (8.2). Recent pages come from the relay. Older ones come from Walrus, through an indexer or straight from the chain.
- New messages arrive live over a WebSocket while the app is open.
- Each message shows its sender's address, its time and the message it replies to. Before showing anything, the app checks the sender's signature, their session and the relay's receipt.
- Messages are ordered by the relay's sequence number. If one is missing, the app shows a marker in its place, for example "1 message missing" between 41 and 43 (5.5).
- New members can read the whole history from before they joined (6.1, open question 4).
- History goes back as far as storage lasts. That's one year by default, longer if the operator renews (7.6).

## 4. Sending a message

In v1 a user can send:

- text, plain or markdown
- a reply to another message in the same conversation
- mentions of addresses and OUs
- file attachments (section 5)

A message passes through four states, and the app can show each one (4.1).

| State | What it means | What the user might see |
|---|---|---|
| Queued | Saved in the device's outbox. Survives going offline or closing the app | Sending |
| Accepted | The relay signed a receipt and pushed the message to every member online | Sent |
| Sealed | Stored on Walrus and announced on Sui. Readable without the relay | Stored |
| Expired | Its storage period has ended | Gone from history |

- Sealing can take up to 12 hours when traffic is low, because a quilt waits until it's full or 12 hours old (7.3). Other members see the message as soon as it's accepted, so the wait only delays the "stored" mark.
- Retries are automatic and safe. A resend reuses the same message ID, so it never shows up twice (8.1).
- If a message still isn't sealed 12 hours after acceptance, plus a grace period, the app warns the user and resubmits it. The receipt is proof the relay accepted it.
- Default limits are 30 messages a minute and 5 MB a day per address, and 16 KiB per message once encrypted. A 1,800-character message uses about 2 KB of that (7.7).
- On an OU channel, if a board member has been removed since the channel's key was made, the app rotates the key before sending. That's a sponsored Sui transaction, so the wallet asks the user to approve it, but it costs them nothing (5.4, 8.3).

## 5. Attachments

- A message can carry files, up to 100 MB per message by default (5.10).
- Recipients see each file's name, type and size, which travel inside the encrypted message. The file downloads when they open it. The relay and the public only see how many chunks there are and how big they are.
- Until the message is sealed, the file comes from the relay. After that it comes from Walrus. Either way the app checks every chunk and the whole file, so a damaged or swapped file fails instead of opening.
- Files download in 4 MiB pieces, so a large download can resume.
- Forwarding a file to another conversation means uploading it again in v1.

## 6. Starting and managing conversations

| Action | Who can do it | What happens |
|---|---|---|
| Start a DM or group | Anyone | Creates a Thread with the chosen addresses. The creator is its admin |
| Start an OU channel | Anyone | Creates a Thread scoped to the OU. Its members are the OU's governance members |
| Add people to a DM or group | An admin | They can read the whole history straight away |
| Remove people from a DM or group | An admin | The key rotates in the same transaction. They can no longer open the conversation, history included |
| Leave a DM or group | Any member | Same as being removed |

Each action is one Sui transaction the relay sponsors. The wallet asks for approval, but the user pays nothing. Quotas on creating threads and a daily sponsorship cap apply (7.4, 7.7).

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

[consuming.md](consuming.md#request-2-everything-a-user-can-read) draws this as a sequence diagram. The same sync works with the relay offline, by rebuilding each conversation from Sui and Walrus alone (5.11). That's slower, but it doesn't depend on anyone's database. Messages that were accepted but not yet sealed only exist on the relay, so a sync while the relay is down can show them as missing for up to 12 hours.

## 9. What others can see

| Who | Can see | Can't see |
|---|---|---|
| Other members | Everything in the conversation | |
| The relay operator | Who sends to which conversation and when, the member list, OU claims, IP addresses and sizes | Message text, file names or file contents |
| Anyone else | The sender, conversation ID and time of each message, sizes, and whether an address or OU appears in a given quilt | Message text, file names or file contents |
| A removed member | Messages they decrypted, or whose keys they kept, before removal | Anything sent after they left |

Messages can't be edited or deleted in v1. They stay on Walrus until their storage period ends.

## 10. When something goes wrong

| Situation | What the user sees |
|---|---|
| A message uses a kind the app doesn't know | A placeholder in its place asking them to update the app (5.9) |
| A message fails its signature or receipt check | It isn't shown as a normal message. The app marks it as failed |
| A message is missing from the sequence | A "message missing" marker in its place |
| The session has expired | A prompt to sign in again |
| Too many messages or bytes today | An error saying to try again later |
| A message or file is too big | An error when they try to send it |
| A message isn't stored after 12 hours | A warning, and the app resubmits it |
| The key rotated while they were sending | Nothing. The app fetches the new key and sends again |
| They were removed from the conversation | The conversation won't open |
| History older than the storage period | The conversation starts at the oldest message still stored |

## Not in v1

- Editing, deleting and reacting to messages. The message kinds are reserved for phase 2 (5.3).
- Conversation names and topics. `ThreadMeta` is reserved for phase 2.
- Hiding from the public who talks to whom. Private threads are phase 2.
- Forwarding an attachment without uploading it again.
- Loading one reply chain without the rest of the conversation (open question 15).

## Gaps this list turns up

1. **Conversation names.** v1 has nowhere to store a name. An OU can have several channels, so the list can't tell them apart. Moving `ThreadMeta` (kind 5) into v1 would fix that.
2. **Who can create OU channels.** Anyone can create a channel scoped to any OU, and it would appear in every board member's list. `create` with OU scope should probably require the caller to be a governance member.
3. **Attachment quota.** Attachments count toward the 5 MB daily byte quota, so the 100 MB attachment limit can't actually be reached with default settings (open question 13).
4. **Notifications while the app is closed.** The relay only pushes over a WebSocket while the app is open. There's no push notification path, and the relay can't see mentions to trigger one.
5. **Read position across devices.** Unread counts and the last-read point live on each device. Nothing syncs them.
6. **Two wallet prompts at sign-in** (open question 3).
7. **OU channels only cover board-governed OUs** (open question 10).
