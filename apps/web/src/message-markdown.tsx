import Markdown, { type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";

const markdownComponents: Components = {
  a({ href, children }) {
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

const gfmPlugins = [remarkGfm];
const highlightingPlugins = [rehypeHighlight];

export default function MessageMarkdown({ text, streaming }: { text: string; streaming: boolean }) {
  return (
    <Markdown
      skipHtml
      disallowedElements={["img"]}
      remarkPlugins={gfmPlugins}
      rehypePlugins={streaming ? [] : highlightingPlugins}
      components={markdownComponents}
    >
      {text}
    </Markdown>
  );
}
