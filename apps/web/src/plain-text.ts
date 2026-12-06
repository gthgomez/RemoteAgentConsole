import { MarkdownAsync } from "react-markdown";
import remarkGfm from "remark-gfm";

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

export async function markdownToPlainText(markdown: string) {
  let text = "";
  await MarkdownAsync({
    children: markdown,
    skipHtml: true,
    remarkPlugins: [
      remarkGfm,
      // Read the source tree before rendering. No HTML or browser selection is needed.
      () => (tree: Node) => {
        text = plain(tree);
      },
    ],
  });
  return text;
}
