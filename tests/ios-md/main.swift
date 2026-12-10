// Round-trip check for the iOS Markdown parser. Run from the repository root:
//   swiftc ios/Hebdo/Sources/MarkdownBlocks.swift tests/ios-md/main.swift -o /tmp/ios-md && /tmp/ios-md
import Foundation

func check(_ ok: Bool, _ what: String) {
    if !ok { print("FAIL: \(what)"); exit(1) }
}
func same(_ got: String, _ want: String, _ what: String) {
    if got != want { print("FAIL: \(what)\n  got:  \(got.debugDescription)\n  want: \(want.debugDescription)"); exit(1) }
}
func edit(_ src: String, _ at: Int, _ change: (inout NoteBlock) -> Void) -> String {
    var bs = MarkdownBlocks.parse(src)
    change(&bs[at])
    return MarkdownBlocks.serialize(bs)
}

// A note that is opened and saved without an edit comes back byte for byte, whoever wrote it.
// The Mac parser must pass the same samples: tests/md.test.js.
let samples = try! JSONDecoder().decode([String].self, from: Data(contentsOf: URL(fileURLWithPath: "tests/as-written.json")))
check(samples.count > 20, "samples loaded")
for src in samples { same(MarkdownBlocks.serialize(MarkdownBlocks.parse(src)), src, "as written") }

// An edit rewrites its own block only, and that block keeps the marker it had in the file.
same(edit("---\ntitle: A\n---\n\ntext\n", 3) { $0.text = "new" }, "---\ntitle: A\n---\n\nnew\n", "front matter stays")
same(edit("one\ntwo\nthree\n", 1) { $0.text = "2" }, "one\n2\nthree\n", "wrapped paragraph stays together")
same(edit("#### Deep\n\ntext\n", 0) { $0.text = "Deeper" }, "#### Deeper\n\ntext\n", "heading level")
same(edit("* a\n* b\n", 1) { $0.text = "c" }, "* a\n* c\n", "bullet style")
same(edit("- a\n\t- [ ] b\n", 1) { $0.checked = true }, "- a\n\t- [x] b\n", "ticking keeps the tab")
same(edit("5. a\n6. b\n", 1) { $0.text = "c" }, "5. a\n6. c\n", "list start")
same(edit("~~~js\na\n~~~\n", 0) { $0.text = "b" }, "~~~js\nb\n~~~\n", "fence style")
same(edit("> [!NOTE] Title\n> a\n", 0) { $0.text = "b" }, "> [!NOTE] Title\n> b\n", "callout title")
same(edit("> [!TIP]\n> one\n>\n> - two\n", 0) { $0.text = "one!\n\n- two" }, "> [!TIP]\n> one!\n>\n> - two\n", "callout lines")
// A table is one block of Markdown lines, alignment row included.
let table = "# Plan\n\n| A | B \\| pipe |\n| :--- | ---: |\n| 1 | 2 |\n\nafter\n"
check(MarkdownBlocks.parse(table).map(\.type) == [.h1, .table, .p], "table is one block")
same(edit(table, 2) { $0.text = "later" }, table.replacingOccurrences(of: "after", with: "later"), "table survives an edit elsewhere")
same(edit(table, 1) { $0.text += "\n| 3 | 4 |" }, table.replacingOccurrences(of: "| 1 | 2 |", with: "| 1 | 2 |\n| 3 | 4 |"), "table row added")
// A block that became another kind of block, or is new, gets the usual blank line around it.
same(edit("one\ntwo\n", 1) { $0.type = .h2 }, "one\n\n## two\n", "new kind of block")
var bs = MarkdownBlocks.parse("one\ntwo\n")
bs.insert(NoteBlock(type: .p, text: "new"), at: 1)
same(MarkdownBlocks.serialize(bs), "one\n\nnew\n\ntwo\n", "new block")
// A rearranged list counts from 1 again.
bs = MarkdownBlocks.parse("1. a\n2. b\n3. c\n")
bs.append(bs.removeFirst())
same(MarkdownBlocks.serialize(bs), "1. b\n2. c\n3. a\n", "moved item")

// An empty item is an item. A paragraph that is only a marker is a paragraph.
check(MarkdownBlocks.parse("- \n-\n# \n#\n1. \n1.\n").map { "\($0.type.rawValue):\($0.text)" } == ["ul:", "p:-", "h1:", "p:#", "ol:", "p:1."], "empty items")

// Blocks made in the editor carry no `orig`. They are written in the usual form.
let doc = "# Title\n\nSome **bold** text.\n\n- one\n  - nested\n- two\n\n1. first\n2. second\n\n- [ ] todo\n- [x] done\n\n> a quote\n\n> [!NOTE]\n> callout text\n\n---\n\n```swift\nlet x = 1\n```\n"
same(MarkdownBlocks.serialize(MarkdownBlocks.parse(doc).map { var b = $0; b.orig = nil; return b }), doc, "plain form")
print("ios md ok")
