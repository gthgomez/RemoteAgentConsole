import Markdown, { type Components, defaultUrlTransform } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { CopyText } from "./conversation-export";

const markdownComponents: Components = {
  img({ alt, src }) {
    return (
      <span className="file-reference">
        {alt || "Image"} <small>{src === "#local-file" ? "On PC" : "Image hidden"}</small>
      </span>
    );
  },
  a({ href, children }) {
    if (href === "#local-file")
      return (
        <span className="file-reference">
          {children} <small>On PC · Check Files</small>
        </span>
      );
    if (!href || !/^https?:\/\//i.test(href)) return <span>{children}</span>;
    return (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    );
  },
  table({ children }) {
    return (
      <section className="table-scroll" aria-label="Table">
        <table>{children}</table>
      </section>
    );
  },
};

type MarkdownNode = {
  type: string;
  value?: string;
  children?: readonly MarkdownNode[];
};

function codeText(node: MarkdownNode): string {
  if (node.type === "text") return node.value ?? "";
  return node.children?.map(codeText).join("") ?? "";
}

const completedComponents: Components = {
  ...markdownComponents,
  pre({ children, node }) {
    const code = node?.children.find(
      (child) => child.type === "element" && child.tagName === "code",
    );
    if (!code) return <pre>{children}</pre>;
    const classes = code.type === "element" ? code.properties.className : undefined;
    const language = Array.isArray(classes)
      ? classes.find((name) => typeof name === "string" && name.startsWith("language-"))
      : undefined;
    return (
      <figure className="copyable-code">
        <figcaption className="code-copy-bar">
          <span>{typeof language === "string" ? language.slice("language-".length) : "Code"}</span>
          <CopyText label="Copy code" text={() => codeText(code)} />
        </figcaption>
        <pre>{children}</pre>
      </figure>
    );
  },
};

const gfmPlugins = [remarkGfm];
const highlightingPlugins = [rehypeHighlight];

export default function MessageMarkdown({ text, streaming }: { text: string; streaming: boolean }) {
  return (
    <Markdown
      skipHtml
      urlTransform={(url) =>
        /^(?:[a-z]:[\\/]|file:|sandbox:)/i.test(url) ? "#local-file" : defaultUrlTransform(url)
      }
      remarkPlugins={gfmPlugins}
      rehypePlugins={streaming ? [] : highlightingPlugins}
      components={streaming ? markdownComponents : completedComponents}
    >
      {text}
    </Markdown>
  );
}
