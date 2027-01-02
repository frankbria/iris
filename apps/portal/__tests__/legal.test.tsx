import { readFileSync } from "node:fs"
import path from "node:path"

import { render, screen, within } from "@testing-library/react"

import { LEGAL_LINKS, LegalDocument } from "@/components/legal-document"
import { parseLegal, readLegal } from "@/lib/legal"

const BANNER = "Draft — pending review; not yet in effect"
const doc = (extra = "", body = "## A\n\nText") =>
  parseLegal(`---\ntitle: T\nversion: 2026-01-01\n${extra}---\n${body}`)

describe("legal documents", () => {
  it("shows the draft banner only while front matter says draft", () => {
    const { rerender } = render(<LegalDocument doc={doc("draft: true\n")} />)
    expect(screen.getByRole("note").textContent).toBe(BANNER)
    rerender(<LegalDocument doc={doc()} />)
    expect(screen.queryByText(BANNER)).toBeNull()
  })

  it("renders headings, lists, bold and safe links, and escapes markup", () => {
    render(
      <LegalDocument
        doc={doc(
          "",
          "## Head\n\n- one **bold**\n- [site](/terms)\n\n<script>x</script> [bad](javascript:alert(1))"
        )}
      />
    )
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Head")
    expect(screen.getAllByRole("listitem")).toHaveLength(2)
    expect(screen.getByText("bold").tagName).toBe("STRONG")
    expect(
      screen.getByRole("link", { name: "site" }).getAttribute("href")
    ).toBe("/terms")
    // Markup is text, and a javascript: link is only its label.
    expect(screen.getByText(/<script>x<\/script>/)).toBeTruthy()
    expect(screen.queryByRole("link", { name: "bad" })).toBeNull()
  })

  it("requires front matter", () => {
    expect(() => parseLegal("# no front matter")).toThrow(/front matter/)
  })

  it("parses a file with CRLF line endings", () => {
    const d = parseLegal(
      "---\r\ntitle: T\r\nversion: 2026-01-01\r\ndraft: true\r\n---\r\n| A | B |\r\n|---|---|\r\n| 1 | 2 |\r\n"
    )
    expect(d).toMatchObject({ title: "T", version: "2026-01-01", draft: true })
    render(<LegalDocument doc={d} />)
    expect(screen.getAllByRole("row")).toHaveLength(2)
  })

  // Browsers read `\` as `/` and drop tab/newline from URLs, so `/\evil.com` and
  // `/<TAB>/evil.com` are protocol-relative links off the site.
  const REFUSED = [
    "/\\evil.com",
    "//evil.com",
    "/\t/evil.com",
    "data:text/html,x",
    " JaVaScRiPt:void0",
    "https:/\\x",
    "http://plain.example/",
    "mailto:a@b.co?subject=x",
    "mailto:a@b.co?bcc=c@d.co",
    "mailto:a@b",
    "MAILTO:a@b.co",
  ]
  const KEPT = ["/terms", "https://ok.example/", "mailto:support@example.com"]

  it.each([
    ["a paragraph", (md: string) => md],
    ["a table cell", (md: string) => `| H |\n|---|\n| ${md} |`],
  ])("keeps only site paths, https links and bare mailto: in %s", (_, wrap) => {
    for (const href of [...REFUSED, ...KEPT]) {
      const { unmount } = render(
        <LegalDocument doc={doc("", wrap(`[go](${href})`))} />
      )
      const link = screen.queryByRole("link", { name: "go" })
      if (KEPT.includes(href)) expect(link?.getAttribute("href")).toBe(href)
      else expect(link).toBeNull()
      // A refused link is still its label.
      expect(screen.getByText("go")).toBeTruthy()
      unmount()
    }
  })

  it("the shipped files parse, and carry the versions the server enforces", async () => {
    const { LEGAL_VERSIONS } = await import("../../../src/legal/versions")
    for (const name of ["terms", "acceptable-use"] as const) {
      const d = readLegal(name)
      expect(d.version).toBe(LEGAL_VERSIONS[name])
      expect(d.body.length).toBeGreaterThan(500)
    }
  })

  it("renders a pipe table, escaping its cells like any text", () => {
    render(
      <LegalDocument
        doc={doc(
          "",
          "| Name | Link |\n|---|---|\n| <b>x</b> | [ok](/privacy) |\n| **y** | [bad](javascript:alert(1)) |"
        )}
      />
    )
    const table = screen.getByRole("table")
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((h) => h.textContent)
    ).toEqual(["Name", "Link"])
    expect(within(table).getAllByRole("row")).toHaveLength(3)
    expect(within(table).getByText("<b>x</b>").tagName).toBe("TD")
    expect(within(table).getByText("y").tagName).toBe("STRONG")
    expect(
      within(table).getByRole("link", { name: "ok" }).getAttribute("href")
    ).toBe("/privacy")
    expect(within(table).queryByRole("link", { name: "bad" })).toBeNull()
  })

  it("leaves pipe lines without a separator row as a paragraph", () => {
    render(<LegalDocument doc={doc("", "| a | b |\n| c | d |")} />)
    expect(screen.queryByRole("table")).toBeNull()
  })

  it("links every legal document from the footer", () => {
    render(<LegalDocument doc={doc()} />)
    const nav = screen.getByRole("navigation", { name: "Legal" })
    expect(
      within(nav)
        .getAllByRole("link")
        .map((a) => a.getAttribute("href"))
    ).toEqual(LEGAL_LINKS.map(([href]) => href))
  })

  it("the published documents parse, are in effect, and carry their pinned versions", async () => {
    const { PUBLISHED_VERSIONS } = await import("../../../src/legal/versions")
    for (const name of ["privacy", "subprocessors", "dpa"] as const) {
      const d = readLegal(name)
      expect(d.version).toBe(PUBLISHED_VERSIONS[name])
      expect(d.draft).toBe(false)
      expect(d.body.length).toBeGreaterThan(500)
    }
  })

  it("no shipped document is a draft or keeps a [placeholder] (#450)", () => {
    for (const name of [
      "terms",
      "acceptable-use",
      "privacy",
      "subprocessors",
      "dpa",
    ] as const) {
      const d = readLegal(name)
      expect(d.draft).toBe(false)
      // A bracket not opening a link is placeholder text. The DPA keeps one on purpose:
      // the customer's own details, filled in when it is signed.
      const left = (d.body.match(/\[[^\]]*\](?!\()/g) ?? []).filter(
        (m) => !(name === "dpa" && m === "[customer legal name, address]")
      )
      expect({ name, left }).toEqual({ name, left: [] })
    }
  })

  it("every link written in a shipped document renders as a link (#450)", () => {
    for (const name of [
      "terms",
      "acceptable-use",
      "privacy",
      "subprocessors",
      "dpa",
    ] as const) {
      const d = readLegal(name)
      const written = [...d.body.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map(
        (m) => m[1]
      )
      const { container, unmount } = render(<LegalDocument doc={d} />)
      const rendered = [...container.querySelectorAll("main a")].map((a) =>
        a.getAttribute("href")
      )
      for (const href of written)
        expect({ name, href, ok: rendered.includes(href) }).toEqual({
          name,
          href,
          ok: true,
        })
      unmount()
    }
  })

  it("the subprocessor table names hosting, email, the AI vendors and Stripe", () => {
    render(<LegalDocument doc={readLegal("subprocessors")} />)
    const rows = within(screen.getByRole("table"))
      .getAllByRole("row")
      .map((r) => r.textContent ?? "")
    for (const name of ["Hostinger", "Proton", "OpenAI", "Anthropic", "Stripe"])
      expect(rows.some((r) => r.includes(name))).toBe(true)
  })

  // The owner's new business address (2 Jan 2027), line for line, joined as prose.
  it("the privacy policy, terms and DPA give the business postal address", () => {
    const address = [
      "Noatak Enterprises, LLC",
      "2501 W Happy Valley Rd Suite 4",
      "#1054",
      "Phoenix, AZ 85085",
      "United States",
    ]
    for (const [name, at] of [
      ["privacy", "Our postal address is "],
      ["terms", "or write to us at "],
      ["dpa", "an Arizona limited liability company, "],
    ] as const) {
      const { container, unmount } = render(
        <LegalDocument doc={readLegal(name)} />
      )
      const text = container.querySelector("main")?.textContent ?? ""
      const full =
        name === "dpa" ? address.slice(1).join(", ") : address.join(", ")
      expect({ name, found: text.includes(`${at}${full}`) }).toEqual({
        name,
        found: true,
      })
      unmount()
    }
  })

  it("the DPA template in docs/ is the page the portal publishes", () => {
    const file = (p: string) =>
      readFileSync(path.join(process.cwd(), p), "utf8")
    expect(file("../../docs/legal/dpa-template.md")).toBe(
      file("content/legal/dpa.md")
    )
  })
})
