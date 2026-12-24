// How a message travels: from the sender's app through the home gateway to
// the members online, then into a Walrus quilt that the gateway announces on
// Sui. Seal releases keys only to the members the Thread on Sui lists, and
// members read history straight from Walrus.
#import "../lib/draw.typ": canvas, unit, arrow, note

#let flow = canvas(440pt, 262pt, {
  // Top row: the message's path.
  unit(60pt, 18pt, 110pt, 58pt, [Sender's app], lines: ([shrinks, locks], [and signs it]))
  arrow((115pt, 47pt), (158pt, 47pt))
  note(119pt, 22pt, [locked,\ signed])

  unit(220pt, 12pt, 124pt, 70pt, [Home gateway], lines: ([checks the signer], [is a member,], [numbers it]))
  arrow((282pt, 47pt), (325pt, 47pt))
  note(288pt, 31pt, [live])

  unit(380pt, 18pt, 110pt, 58pt, [Members' apps], lines: ([unlock it and], [check the signer]))

  // Down to storage.
  arrow((220pt, 82pt), (220pt, 170pt))
  note(226pt, 104pt, [stores\ a quilt])

  arrow((168pt, 82pt), (168pt, 128pt), (60pt, 128pt), (60pt, 170pt))
  note(66pt, 106pt, [announces\ the quilt])

  arrow((270pt, 170pt), (270pt, 142pt), (350pt, 142pt), (350pt, 76pt))
  note(276pt, 128pt, [history])

  arrow((410pt, 170pt), (410pt, 76pt))
  note(415pt, 110pt, [keys])

  // Bottom row: where things are kept.
  unit(60pt, 170pt, 110pt, 62pt, [Sui], lines: ([conversations,], [members, keys,], [announcements]))
  unit(220pt, 170pt, 124pt, 56pt, [Walrus], lines: ([quilts of many], [messages, a year]))
  unit(380pt, 170pt, 110pt, 56pt, [Seal], lines: ([keys for], [members only]))

  arrow((380pt, 226pt), (380pt, 246pt), (60pt, 246pt), (60pt, 232pt), dash: "dashed")
  note(220pt, 250pt, [asks Sui who's a member], at: center)
})
