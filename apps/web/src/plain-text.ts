import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm).freeze();

type Node = {
  type: string;
  value?: string | undefined;
  children?: readonly Node[] | undefined;
  alt?: string | null | undefined;
  url?: string | undefined;
  identifier?: string | undefined;
  ordered?: boolean | null | undefined;
  start?: number | null | undefined;
  checked?: boolean | null | undefined;
};

function plain(node: Node): string {
  const children = node.children?.map(plain) ?? [];
  switch (node.type) {
    case "root":
      return children.join("\n\n");
    case "list":
      return children
        .map((text, index) => {
          const marker = node.ordered ? `${(node.start ?? 1) + index}. ` : "- ";
          return marker + text;
        })
        .join("\n");
    case "listItem": {
      const marker = node.checked === true ? "[x] " : node.checked === false ? "[ ] " : "";
      return marker + children.join("\n");
    }
    case "table":
      return children.join("\n");
    case "tableRow":
      return children.join("\t");
    case "break":
      return "\n";
    case "image":
    case "imageReference":
      return node.alt ?? "";
    case "link": {
      const label = children.join("");
      return node.url && label !== node.url ? `${label} (${node.url})` : label;
    }
    case "blockquote":
      return children.join("\n\n");
    case "footnoteReference":
      return `[${node.identifier}]`;
    case "footnoteDefinition":
      return `[${node.identifier}] ${children.join("\n")}`;
    default:
      return node.value ?? children.join("");
  }
}

export function markdownToPlainText(markdown: string) {
  return plain(parser.parse(markdown));
}
