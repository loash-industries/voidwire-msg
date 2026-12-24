// The layout of the Voidwire Msg brief. A copy of the `armature-brief`
// layout in the Armature repo (whitepaper/lib/template.typ), so the two
// briefs look alike: a compact title block instead of a title page, no
// contents page, unnumbered headings that don't start new pages.

// Typography and element styles.
#let base-styles(body) = {
  set text(
    font: "New Computer Modern",
    size: 11pt,
    lang: "en",
  )

  set par(
    justify: true,
    leading: 0.7em,
    first-line-indent: 1.2em,
  )

  show raw.where(block: false): it => {
    set text(9.5pt)
    box(
      fill: luma(240),
      inset: (x: 3pt, y: 1pt),
      radius: 2pt,
      it,
    )
  }

  show figure: it => {
    set text(size: 10pt)
    it
    v(0.5em)
  }

  show link: set text(fill: rgb("#1a5276"))

  // Tables: light rules, a shaded bold header row, ragged text in cells.
  // Tables are left bare (not wrapped in figures) so they can break across pages.
  set table(
    stroke: 0.5pt + luma(190),
    inset: (x: 6pt, y: 5pt),
    fill: (_, y) => if y == 0 { luma(238) },
  )
  show table.cell: set text(9.5pt)
  show table.cell: set par(justify: false, first-line-indent: 0em, leading: 0.55em)
  show table.cell.where(y: 0): strong

  body
}

#let brief(
  title: none,
  subtitle: none,
  authors: (),
  date: none,
  logo: none,
  // Shown at the top left of every page after the first.
  running-title: none,
  // The opening paragraph, set under the title block.
  summary: none,
  // The most pages the document may run to. The build fails past it.
  max-pages: none,
  body,
) = {
  set document(
    title: title,
    author: authors.map(a => a.name),
  )

  set page(
    paper: "a4",
    margin: (x: 2.5cm, y: 2.5cm),
    numbering: "1",
    number-align: center,
    header: context {
      if counter(page).get().first() > 1 {
        set text(8pt, fill: luma(120))
        smallcaps(running-title)
        h(1fr)
        smallcaps[Draft]
      }
    },
  )

  show: base-styles

  // Sticky, so a heading never sits alone at the foot of a page.
  show heading.where(level: 1): it => {
    v(0.7em)
    set text(13pt, weight: "bold")
    block(below: 0.7em, sticky: true, it.body)
  }

  show heading.where(level: 2): it => {
    v(0.5em)
    set text(11pt, weight: "bold", style: "italic")
    block(below: 0.5em, sticky: true, it.body)
  }

  // --- Title block ---
  {
    set par(first-line-indent: 0em, justify: false)
    grid(
      columns: (auto, 1fr),
      column-gutter: 0.7cm,
      align: horizon,
      if logo != none { image(logo, width: 2.1cm) },
      [
        #text(24pt, weight: "bold")[#title]
        #if subtitle != none {
          v(-0.5em)
          text(13pt, fill: luma(80))[#subtitle]
        }
        #v(-0.2em)
        #text(9.5pt, fill: luma(100))[
          #authors.map(a => a.name).join(", ", last: " and ")
          #if date != none [#h(0.6em) · #h(0.6em) #date]
        ]
      ],
    )
    v(0.2em)
    line(length: 100%, stroke: 0.5pt + luma(190))
    v(0.2em)
  }

  if summary != none {
    summary
    parbreak()
  }

  body

  if max-pages != none {
    context {
      let pages = counter(page).final().first()
      assert(
        pages <= max-pages,
        message: "this document runs to " + str(pages) + " pages; the limit is " + str(max-pages),
      )
    }
  }
}
