// Drawing helpers for the brief's figures, copied from the Armature
// litepaper's figures (litepaper/figures/structures.typ in the Armature repo)
// so the two briefs' diagrams look alike. Plain Typst, so the build needs no
// packages.

#let ink = black
#let soft = luma(105)

#let mono(body, size: 8pt, weight: "regular", fill: ink) = text(
  font: "DejaVu Sans Mono",
  size: size,
  weight: weight,
  fill: fill,
  body,
)

// A fixed-size drawing area. Everything inside is placed absolutely.
#let canvas(w, h, body) = box(width: w, height: h, {
  set par(justify: false, first-line-indent: 0em, leading: 0.45em, spacing: 0.45em)
  body
})

// Straight segments through the given points.
#let wire(..points, dash: none) = {
  let ps = points.pos()
  for i in range(ps.len() - 1) {
    place(line(
      start: ps.at(i),
      end: ps.at(i + 1),
      stroke: (paint: ink, thickness: 0.8pt, dash: dash),
    ))
  }
}

#let head(x, y, dir) = {
  let a = 3pt
  let l = 6pt
  let pts = if dir == "down" {
    ((x - a, y - l), (x + a, y - l), (x, y))
  } else if dir == "up" {
    ((x - a, y + l), (x + a, y + l), (x, y))
  } else if dir == "left" {
    ((x + l, y - a), (x + l, y + a), (x, y))
  } else {
    ((x - l, y - a), (x - l, y + a), (x, y))
  }
  place(polygon(fill: ink, stroke: none, ..pts))
}

// An orthogonal arrow through the given points, with its head at the last
// one, pointing along the last segment.
#let arrow(..points, dash: none) = {
  let ps = points.pos()
  let n = ps.len()
  let (x1, y1) = ps.at(n - 2)
  let (x2, y2) = ps.at(n - 1)
  let dir = if x1 == x2 {
    if y2 > y1 { "down" } else { "up" }
  } else {
    if x2 > x1 { "right" } else { "left" }
  }
  let back = 6pt
  let stop = if dir == "down" {
    (x2, y2 - back)
  } else if dir == "up" {
    (x2, y2 + back)
  } else if dir == "right" {
    (x2 - back, y2)
  } else {
    (x2 + back, y2)
  }
  wire(..ps.slice(0, n - 1), stop, dash: dash)
  head(x2, y2, dir)
}

// A box centered on x with its top edge at y. The bold line names it and
// the plain lines say what it does.
#let unit(x, y, w, h, title, lines: (), dash: none, fill: none) = place(
  dx: x - w / 2,
  dy: y,
  block(
    width: w,
    height: h,
    stroke: (paint: ink, thickness: 1pt, dash: dash),
    fill: fill,
    radius: 2pt,
    inset: (x: 4pt, y: 4pt),
    align(center + horizon, {
      mono(weight: "bold", title)
      for l in lines {
        linebreak()
        mono(size: 7pt, l)
      }
    }),
  ),
)

// A small label. `at` says which side of x the text hangs from.
#let note(x, y, body, at: left, width: 160pt, size: 7pt, fill: ink) = {
  let t = mono(size: size, fill: fill, body)
  if at == left {
    place(dx: x, dy: y, t)
  } else if at == center {
    place(dx: x - width / 2, dy: y, box(width: width, align(center, t)))
  } else {
    place(dx: x - width, dy: y, box(width: width, align(right, t)))
  }
}
