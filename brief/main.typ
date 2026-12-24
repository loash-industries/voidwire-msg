// The Voidwire Msg brief: how the protocol works, in at most six pages, for
// readers who know nothing about blockchains. It follows the Armature brief's
// layout and its worked example, the gate network five players own together,
// and follows that venture's messages through every section.
//
// Everything it states about how Voidwire Msg works comes from the spec
// (../spec/voidwire-msg-spec.md) and its ADRs, and what users see from
// ../docs/user-experiences.md. When those change a fact stated here, change
// it here too. What isn't built yet comes from crates/server/README.md, and
// the limits section names it, so check it when a gap closes.
//
// It says "conversation" where the spec says "thread", and "quilt" only for
// the stored bundle. It may not run past six pages: the build fails if it
// does (max-pages).
#import "lib/template.typ": brief
#import "figures/flow.typ": flow

// Single source of truth for the brief's version, independent of the spec's.
#let version = "v0.1.0"

#show: brief.with(
  title: [Voidwire Msg Brief],
  subtitle: [Encrypted Messaging for EVE Frontier],
  running-title: [Voidwire Msg Brief],
  logo: "../assets/voidwire-mark.svg",
  max-pages: 6,
  authors: ((name: "Hecate"),),
  date: [Draft (#version), December 2026],
  summary: [
    Voidwire Msg lets players and the groups they run talk privately without
    trusting whoever carries their messages. Every message is locked so only
    the conversation's members can read it and signed so nobody can fake it,
    and the history is kept on a public storage network instead of one
    company's servers. This brief explains how it works in plain terms, by
    following five players who own a gate network together. You don't need
    to know anything about blockchains to read it.
  ],
)

= Why Groups Need It

Player groups in EVE Frontier talk on chat servers that one person or company runs. The company can read every message. The history lives on its servers and goes when they do. And somebody keeps the member list by hand, so it drifts away from who's really in the group. An officer voted out of a tribe's leadership stays in the officers' channel until someone remembers to remove them.

Groups that run their assets through Armature, the organization contracts described in the Armature brief, already have a public record of who sits on their board. Their private channels should follow that record, without anyone keeping a second list.

Consider five players who own a gate network together. Their venture is an Armature organization with a board seat for each partner, and an operations team that runs the gates day to day. They need a channel for the partners, one for the operations team, one they share with the builders they hire, and direct messages between any two people. This brief follows their messages through each part of Voidwire Msg, and then sets the channels up step by step.

= What Voidwire Msg Is

Voidwire Msg is an open messaging protocol, a shared set of rules that any app can use to send and read messages. It's built on Sui, the blockchain EVE Frontier runs on, and on Walrus, a storage network that runs alongside Sui and keeps large amounts of data cheaply. It's open source, and apps use it through a toolkit for developers.

Four pieces work together.

- A contract on Sui keeps a record of each conversation: who its members are, its keys, and which gateway carries it. A contract is a program that lives on the blockchain, and nobody can change its record except by its rules.
- Gateways are services that accept messages, deliver them to members who are online, and store them. Anyone can run one. They all follow the same rules, so an app built for one works with all of them.
- Walrus keeps the stored messages, for a year by default.
- Seal, a key service on Sui, hands a conversation's key only to the people the contract lists as members. Every message is locked with that key before it leaves the sender's device, so only members can unlock it.

// Floated, so the text runs on and the figure lands where it fits.
#figure(
  placement: auto,
  flow,
  caption: [How a message travels. The sender's app locks and signs it, and the conversation's gateway numbers it and passes it to the members who are online. Later the gateway stores it on Walrus with many others, in a quilt, and announces the quilt on Sui. Seal gives the key only to people Sui lists as members, and members can read history straight from Walrus.],
)

= How a Message Travels

A message goes through four steps.

+ The sender's app shrinks the message, locks it with the conversation's key and signs it with the sender's account, called an address. It sends it to the conversation's gateway, and keeps a copy until the message is stored, so nothing is lost if the app closes or the connection drops.
+ The gateway checks the signature and that the sender is a member. It gives the message the next number in the conversation and passes it to every member who's online. The sender sees it as sent.
+ The gateway collects messages from many conversations and stores them on Walrus together, in one bundle called a quilt, once the quilt is full or its oldest message has waited 12 hours. Then it announces the quilt on Sui. Storing thousands of messages at a time is what keeps it cheap.
+ Every quilt points back to the gateway's previous quilt, and to the previous quilt that holds each conversation. Anyone with the key can follow those links and rebuild a conversation, in order, from Sui and Walrus alone, even with every gateway offline.

Members see a message as soon as the gateway accepts it. On a quiet day it can take up to 12 hours to be stored, but that only delays when it's marked as stored.

A message can carry text, replies, mentions of players and organizations, and files, up to 5 MB in all. Before showing a message, each member's app checks its signature, that the sender was a member when they sent it, and that the gateway that took it is the one the conversation named. Each conversation's numbers run without gaps, so if a gateway drops a message, the other members' apps show a gap where it belongs, and the sender's app sends it again.

= Who Can Read a Conversation

Every conversation has a scope, set when it's created, that decides who its members are.

#table(
  columns: (auto, 1.4fr, 1fr),
  table.header([Scope], [Who's in it], [In the gate venture]),
  [A list], [Players added by address. Its admins add and remove people], [A direct message between two partners],
  [A board], [Everyone on the board of one Armature organization or team, checked live], [The partners' channel and the operations team's channel],
  [A community], [A list of players, plus the boards of up to eight organizations], [The channel the partners share with their builders],
  [Token holders], [In an organization run by token voting, the delegates whose voting weight reaches the channel's bar], [Not used. A tribe run by its token holders could give them a forum],
)

Seal hands out a key only to current members, and checks again every time it does. So nobody has to add a new partner to the partners' channel. As soon as they're voted onto the board, the channel shows up in their list, with its whole history.

Leaving works the other way. Once someone is removed or leaves, Seal won't give them the key, so they can't open the conversation at all, history included. The key is also replaced, so a copy they kept doesn't unlock anything sent afterwards. When an admin removes someone from a list, the key changes in the same step. When someone leaves, or drops off a board, the next member to send replaces the key first. Their app does this for them.

= Who Pays

Storing messages on the blockchain itself would cost a fortune. Walrus is cheap, but only in bulk, which is why gateways store thousands of messages at a time. A busy gateway pays about 76 cents per million messages for a year of storage, and a quiet one pays about \$4 to \$5 a year however few messages it stores.

The gateway pays for storing messages, so players don't need any tokens to send or read them. Gateways are also meant to pay the small fee when a player creates a conversation or changes its members, but none does yet, so for now the player's own wallet pays it. The public gateway is free, with daily limits on how much each player sends. Other gateways can charge the apps that use them, and an app can run its own. Stored history comes straight from Walrus, so nobody pays a gateway to read their own messages.

= Gateways

Each conversation has one home gateway at a time, recorded on Sui. The home gateway accepts and numbers its new messages. Reading isn't tied to it, since any gateway, any app or anyone with the key can read stored history from Walrus.

Nobody has to trust a gateway with what's said. A gateway can delay or drop messages, but it can't read them, forge them, change them or quietly reorder them, and dropped messages show as gaps. If a gateway misbehaves, shuts down or wants more money than the group will pay, an admin moves the conversation to another one. For a board's channel, any board member can. New messages go to the new gateway, and the history stays where it was and keeps loading.

Anyone can run a gateway without asking permission. All it needs on Sui is an object it creates for itself, called a gateway cap, which lets it announce its quilts. A gateway's quilts only count for the conversations that name it, so a gateway can't slip messages into anyone else's.

= Setting Up the Venture's Channels

Here's how the five partners would set up their messaging, using only the parts described above.

+ Each partner opens an app built on Voidwire Msg and signs in with one wallet signature. Wallets that log in with a game or Google account, like EVE Vault, sign in the same way. After that the app signs each message without asking.

+ One partner creates the partners' channel, scoped to the venture's board. Only a board member can create a channel for a board. All five partners see it straight away, because they're all on the board.

+ A partner on the operations team creates the team's channel, scoped to the team's board. The partners who aren't on the team don't see it.

+ They create a community for the build, with the builders' addresses and the venture's board. Its admins add and remove builders as their contracts start and end.

+ Partners message each other and their builders directly. Both people in a direct message are its admins, so either can move it to another gateway.

+ Everything starts on the free public gateway. If the venture outgrows its limits, a partner moves the channels to a gateway with higher limits, and their history keeps loading.

= When Something Goes Wrong

Most of the value of this setup shows when something goes wrong. The table compares the gate venture's channels with the same five players using a chat server that one of them runs.

#table(
  columns: (1fr, 1fr, 1.3fr),
  table.header([What happens], [On a chat server], [With Voidwire Msg]),
  [A partner is voted off the board], [They stay in the partners' channel until someone removes them], [Seal stops giving them the key at once, and the next message replaces it, so they can't read anything sent after],
  [The partner who runs the server quits and deletes it], [The history goes with it], [Nobody owns the conversations. Their history stays on Walrus, readable by their members, for as long as it's stored],
  [The service carrying the messages goes down], [Everyone waits for it to come back], [A partner moves the channels to another gateway, and their history keeps loading],
  [Someone claims a partner said something they didn't], [A screenshot is easy to fake], [Every message is signed by its sender, and every member's app checks it],
  [The service loses or holds back a message], [Nobody can tell], [The missing number shows as a gap, and the sender's app sends the message again],
  [The service reads the messages], [Nothing stops it], [The gateway only ever sees locked messages],
)

= What Voidwire Msg Guarantees

Voidwire Msg makes the same promises to every conversation.

- Only members can read what's said. Messages and files are locked on the sender's device, and Seal gives the key only to the conversation's current members.
- Messages can't be faked or changed. Every message is signed by its sender, and every member's app checks the signature.
- Missing messages show. Each conversation's messages are numbered without gaps, so a gateway can't drop one unnoticed.
- No gateway can hold a conversation hostage. Keys and membership live on Sui and history lives on Walrus, so admins can move a conversation and keep its history.
- History doesn't depend on any one company. Anyone with the key can rebuild a conversation from Sui and Walrus alone.
- Removed members lose access. Someone removed from a conversation, or from the board it follows, can't get its key and can't read what's sent afterwards.
- The rules are public. Every gateway and app follows the same open protocol, and its code is open source.

= What to Know Before Relying on It

These guarantees have limits, and a group should understand them before it relies on Voidwire Msg. Each limit below comes with what a group can do about it.

- Who talks to whom is public. Only what's said and the files are locked. Anyone can see who sent each message, to which conversation, when, which message it replies to and how big it is, as soon as a gateway accepts it. The home gateway also sees senders' internet addresses. A group that needs to hide who it talks to shouldn't rely on Voidwire Msg for that.
- Messages can't be edited or deleted. They stay stored until their storage runs out, a year by default. Members should write as if what they send is permanent.
- Removing someone only protects what comes after. Anything they already read, or a key they kept, still opens the messages from before they left, and a key that leaks later opens everything locked with it. Members should assume that anyone who was ever in a conversation can read what was said while they were in it.
- In a token holders' channel, leaving takes longer to show. Voting weight is counted once a day, and some changes only show when the key reaches its age limit, so someone who drops out can sometimes keep reading new messages for up to a week. A group should keep its most sensitive talk in a board's channel.
- An app you sign in to can act as you. Until your session ends, it can read all your conversations and send in any of them. Players should sign in only to apps they trust.
- History lasts only as long as its storage. Gateways are meant to renew storage, but none does yet, so stored messages expire after a year. A group that needs a longer record should save it before then.
- It isn't finished. The protocol is a draft, nothing runs on Sui's main network yet, and its contract hasn't been audited. Gateways don't yet relay each other's live messages, so live delivery depends on the home gateway until they do. The team that publishes the contract can change its rules in an upgrade, and promises to announce each upgrade at least 14 days ahead, except for security fixes. A group should keep anything it can't afford to lose or leak off Voidwire Msg for now.
