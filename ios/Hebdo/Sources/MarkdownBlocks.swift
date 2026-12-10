import Foundation

// Markdown <-> block model. The same rules as ui/md.js, and both must pass tests/as-written.json.
//
// parse() records where each block came from in `orig`. serialize() writes a block back
// exactly as it stood in the file unless the block changed, so opening a note never
// reformats it and an edit only rewrites the block it touched.

enum BlockType: String, Equatable {
    case p, h1, h2, h3, ul, ol, todo, quote, callout, code, table, divider

    var isList: Bool { self == .ul || self == .ol || self == .todo }
    /// Blocks whose text is several lines. Return adds a line instead of a new block.
    var isMultiline: Bool { self == .code || self == .table }
}

/// How a block stood in the file.
struct BlockOrigin: Equatable {
    var src: String            // the block as written
    var pre: String?           // one-line blocks: indentation and marker
    var sep: String            // what stood before it
    var head: Bool             // it was the first block
    var tail: String? = nil    // the last block only: what followed it
    var seq: Int
    var type: BlockType
    var indent: Int
    var key: String
    var n = 0                  // numbered items: the number as written
    var after: Int? = nil      // numbered items: the item this one followed
    var first = false          // numbered items: it began its list
}

struct NoteBlock: Identifiable, Equatable {
    var id = UUID()
    var type: BlockType
    var text: String = ""      // one line, except in code, tables and callouts
    var indent: Int = 0
    var checked: Bool = false
    var kind: String = "NOTE"
    var lang: String = ""
    var orig: BlockOrigin? = nil
}

enum MarkdownBlocks {
    static let calloutKinds = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"]
    static let calloutIcons: [String: String] = [
        "NOTE": "💡",
        "TIP": "✨",
        "IMPORTANT": "❗",
        "WARNING": "⚠️",
        "CAUTION": "🔥",
    ]

    // MARK: - Parse

    static func parse(_ md: String) -> [NoteBlock] {
        let lines = md.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")
        var blocks: [NoteBlock] = []
        var numbered: [Int?] = []   // per indent level: the numbered item the next one follows
        var blank: [String] = []    // blank lines since the previous block
        var i = 0

        while i < lines.count {
            if trimmed(lines[i]).isEmpty { blank.append(lines[i]); i += 1; continue }
            let start = i
            var pre: String? = nil
            var b = next(lines, &i, &pre) // leaves i on the last line it used
            var o = BlockOrigin(
                src: lines[start...i].joined(separator: "\n"),
                pre: pre,
                sep: (blocks.isEmpty ? "" : "\n") + blank.map { $0 + "\n" }.joined(),
                head: blocks.isEmpty,
                seq: blocks.count,
                type: b.type,
                indent: depth(b),
                key: key(b)
            )
            if b.type == .ol {
                fit(&numbered, o.indent + 1)
                o.n = Int(trimmed(o.src).prefix(while: isDigit)) ?? 0
                if let before = numbered[o.indent] { o.after = before } else { o.first = true }
                numbered[o.indent] = o.seq
            } else if !b.type.isList {
                numbered.removeAll()
            }
            b.orig = o
            blocks.append(b)
            blank = []
            i += 1
        }
        if !blocks.isEmpty {
            blocks[blocks.count - 1].orig?.tail = blank.isEmpty ? "" : "\n" + blank.joined(separator: "\n")
        }
        // The editor always has a line to type on.
        if blocks.isEmpty { blocks.append(NoteBlock(type: .p)) }
        return blocks
    }

    /// Reads the block that starts at line i.
    private static func next(_ lines: [String], _ i: inout Int, _ pre: inout String?) -> NoteBlock {
        let line = lines[i]
        let t = trimmed(line)
        // A tab indents one level, like two spaces.
        let lead = line.prefix(while: { $0 == " " || $0 == "\t" })
        let indent = min(6, lead.reduce(0) { $0 + ($1 == "\t" ? 2 : 1) } / 2)

        if let fence = openingFence(t) {
            var code: [String] = []
            var j = i + 1
            while j < lines.count && !closes(lines[j], fence) { code.append(lines[j]); j += 1 }
            // A fence nobody closed runs to the end of the file; trailing blank lines are not code.
            if j == lines.count { while let l = code.last, trimmed(l).isEmpty { code.removeLast() } }
            i = j < lines.count ? j : i + code.count
            return NoteBlock(type: .code, text: code.joined(separator: "\n"), lang: trimmed(String(t.dropFirst(fence.count))))
        }

        // A table stays as its Markdown lines. The Mac app draws it as a grid.
        if t.hasPrefix("|"), i + 1 < lines.count,
           lines[i + 1].range(of: #"^\s*\|?\s*:?-{2,}"#, options: .regularExpression) != nil {
            var rows = [t, trimmed(lines[i + 1])]
            i += 1
            while i + 1 < lines.count, trimmed(lines[i + 1]).hasPrefix("|") {
                i += 1
                rows.append(trimmed(lines[i]))
            }
            return NoteBlock(type: .table, text: rows.joined(separator: "\n"))
        }

        if let kind = calloutKind(t) {
            var body: [String] = []
            while i + 1 < lines.count, trimmed(lines[i + 1]).hasPrefix(">") {
                i += 1
                var s = trimmed(lines[i]).dropFirst()
                if s.first == " " || s.first == "\t" { s = s.dropFirst() }
                body.append(String(s))
            }
            return NoteBlock(type: .callout, text: body.joined(separator: "\n"), kind: kind) // one line of text per line
        }

        if t.count >= 3, let c = t.first, "-*_".contains(c), t.allSatisfy({ $0 == c }) {
            return NoteBlock(type: .divider)
        }

        // One-line blocks. Markers are matched with the trailing space kept, so an empty item
        // ("- ") stays an item while a paragraph that is only "-" stays a paragraph.
        let r = line.dropFirst(lead.count)
        func one(_ type: BlockType, _ raw: Substring, checked: Bool = false, indent: Int = 0) -> NoteBlock {
            pre = String(line.dropLast(raw.count))
            var text = raw
            while let last = text.last, last == " " || last == "\t" { text = text.dropLast() }
            return NoteBlock(type: type, text: String(text), indent: indent, checked: checked)
        }
        if let m = r.wholeMatch(of: #/([#]{1,6})\s+(.*)/#) {
            let levels: [BlockType] = [.h1, .h2, .h3] // deeper headings show as the third level
            return one(levels[min(3, m.1.count) - 1], m.2)
        }
        if let m = r.wholeMatch(of: #/[-*+]\s+\[([ xX])\]\s?(.*)/#) {
            return one(.todo, m.2, checked: m.1 != " ", indent: indent)
        }
        if let m = r.wholeMatch(of: #/[-*+]\s+(.*)/#) { return one(.ul, m.1, indent: indent) }
        if let m = r.wholeMatch(of: #/[0-9]+[.)]\s+(.*)/#) { return one(.ol, m.1, indent: indent) }
        if let m = r.wholeMatch(of: #/>\s?(.*)/#) { return one(.quote, m.1) }
        return one(.p, r)
    }

    // MARK: - Serialize

    static func serialize(_ blocks: [NoteBlock]) -> String {
        var out = ""
        var last: NoteBlock? = nil   // the latest block written
        var prev: NoteBlock? = nil   // the block before this one, written or not
        var counters: [(num: Int, o: BlockOrigin?)?] = [] // per indent level: the latest numbered item

        for b in blocks {
            defer { prev = b }
            // Empty paragraphs are spacing in the editor; Markdown has no way to store them.
            if (b.type == .p || b.type == .table) && b.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
            let o = b.orig
            var num = 0
            if b.type == .ol {
                fit(&counters, b.indent + 1)
                let oo = o?.type == .ol ? o : nil
                // A list that is still as it was in the file keeps its numbers, so one that starts
                // at 5 stays there. From the first new, moved or removed item on, it counts up by one.
                if let c = counters[b.indent] {
                    if let oo, let co = c.o, oo.after == co.seq, c.num == co.n { num = oo.n } else { num = c.num + 1 }
                } else if let oo, oo.first {
                    num = oo.n
                } else {
                    num = 1
                }
                counters[b.indent] = (num, oo)
            } else if !b.type.isList {
                counters.removeAll()
            }

            let text: String
            if let o, o.key == key(b), b.type != .ol || num == o.n {
                text = o.src
            } else if let o, let pre = o.pre, still(b) {
                // An edited line keeps the indentation and marker it had in the file.
                var mark = pre
                if b.type == .ol { mark = mark.replacing(#/[0-9]+/#, with: String(num), maxReplacements: 1) }
                if b.type == .todo { mark = mark.replacing(#/\[.\]/#, with: b.checked ? "[x]" : "[ ]", maxReplacements: 1) }
                text = mark + b.text
            } else {
                text = serializeBlock(b, olNum: num)
            }

            if last != nil {
                // Same-kind or nested list items stay tight; anything else gets a blank line.
                var tight = false
                // Two blocks that are still neighbours, as in the file, keep the lines they had between them.
                var kept = false
                if let prev {
                    tight = prev.type.isList && b.type.isList && (prev.type == b.type || b.indent > 0 || prev.indent > 0)
                    if let o, let po = prev.orig { kept = still(prev) && still(b) && o.seq == po.seq + 1 }
                }
                out += kept ? (o?.sep ?? "\n\n") : tight ? "\n" : "\n\n"
            } else if let o, o.head {
                out += o.sep
            }
            out += text
            last = b
        }
        guard let last else { return "" }
        return out + (last.orig?.tail ?? "\n")
    }

    /// A block written from scratch. Where the block was edited in place it still borrows what
    /// the editor does not show: the fence and the callout's first line.
    private static func serializeBlock(_ b: NoteBlock, olNum: Int) -> String {
        let pad = String(repeating: "  ", count: b.indent)
        let o = b.orig?.type == b.type ? b.orig : nil
        switch b.type {
        case .h1: return "# " + b.text
        case .h2: return "## " + b.text
        case .h3: return "### " + b.text
        case .ul: return pad + "- " + b.text
        case .ol: return pad + "\(olNum). " + b.text
        case .todo: return pad + "- [\(b.checked ? "x" : " ")] " + b.text
        case .quote: return "> " + b.text
        case .callout:
            let kind = b.kind.isEmpty ? "NOTE" : b.kind
            let first = trimmed(o?.src.components(separatedBy: "\n").first ?? "")
            let head = calloutKind(first) == kind ? first : "> [!\(kind)]"
            let body = b.text.components(separatedBy: "\n").map { $0.isEmpty ? ">" : "> " + $0 }.joined(separator: "\n")
            return head + "\n" + (b.text.isEmpty ? "> " : body)
        case .divider: return "---"
        case .code:
            let fence = o.flatMap { openingFence(trimmed($0.src.components(separatedBy: "\n").first ?? "")) } ?? "```"
            return "\(fence)\(b.lang)\n\(b.text)\n\(fence)"
        case .p, .table: return b.text
        }
    }

    // MARK: - Helpers

    private static func trimmed(_ s: String) -> String { s.trimmingCharacters(in: .whitespaces) }
    private static func isDigit(_ c: Character) -> Bool { c.isASCII && c.isNumber }
    private static func depth(_ b: NoteBlock) -> Int { b.type.isList ? b.indent : 0 }

    /// What a block says, whatever it looked like in the file.
    private static func key(_ b: NoteBlock) -> String {
        [b.type.rawValue, b.text, String(depth(b)), b.type == .todo && b.checked ? "x" : "",
         b.type == .callout ? b.kind : "", b.type == .code ? b.lang : ""].joined(separator: "\u{1}")
    }

    /// True while a block is the kind of block, at the depth, it was in the file.
    private static func still(_ b: NoteBlock) -> Bool {
        guard let o = b.orig else { return false }
        return o.type == b.type && o.indent == depth(b)
    }

    /// Cuts or pads a per-level list to `count` levels.
    private static func fit<T>(_ list: inout [T?], _ count: Int) {
        if list.count > count { list.removeLast(list.count - count) }
        while list.count < count { list.append(nil) }
    }

    /// The fence a line opens, three or more backticks or tildes.
    private static func openingFence(_ t: String) -> String? {
        guard let c = t.first, c == "`" || c == "~" else { return nil }
        let run = t.prefix(while: { $0 == c })
        guard run.count >= 3 else { return nil }
        if c == "`", t.dropFirst(run.count).contains("`") { return nil }
        return String(run)
    }

    private static func closes(_ line: String, _ fence: String) -> Bool {
        let s = trimmed(line)
        return s.count >= fence.count && s.allSatisfy { $0 == fence.first }
    }

    /// "NOTE" for "> [!note] Any title".
    private static func calloutKind(_ t: String) -> String? {
        guard t.hasPrefix(">") else { return nil }
        let s = trimmed(String(t.dropFirst()))
        guard s.hasPrefix("[!"), let end = s.firstIndex(of: "]") else { return nil }
        let kind = s[s.index(s.startIndex, offsetBy: 2)..<end]
        guard !kind.isEmpty, kind.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "_" }) else { return nil }
        return kind.uppercased()
    }
}
