// Local-only handoff. Never accept a path from a web request or parse message links.
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";

const [root, kind, target, ...files] = process.argv.slice(2);
if (
  !root ||
  !["--session", "--attachment"].includes(kind) ||
  !target ||
  !files.length ||
  (kind === "--attachment" && !/^[a-f0-9-]{36}$/i.test(target))
) {
  throw new Error(
    "Usage: node scripts/provide-files.mjs VAULT (--session ID | --attachment ID) FILE ...",
  );
}
const vault = await realpath(root);
const samePath = (a, b) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
if (!samePath(vault, resolve(root))) throw new Error("Use the canonical host vault");
const dir = join(vault, "agent-outputs");
await mkdir(dir, { recursive: true, mode: 0o700 });
if (!samePath(await realpath(dir), dir)) throw new Error("Unexpected output directory");
for (const file of files) {
  const displayName = basename(file);
  if (
    !/\.(png|jpe?g|txt|md|json|csv|pdf|zip|html)$/i.test(extname(file)) ||
    displayName.length > 200 ||
    displayName.trim() !== displayName ||
    /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(displayName) ||
    !/^[\x20-\x7e]+$/.test(displayName) ||
    /[<>:"\\|?*]/.test(displayName)
  )
    throw new Error("Unsupported output name or type");
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > 25 * 1024 * 1024)
    throw new Error("Expected a single regular file up to 25 MiB");
  const handle = await open(file, "r");
  let data;
  try {
    const actual = await handle.stat();
    if (
      actual.dev !== info.dev ||
      actual.ino !== info.ino ||
      actual.size !== info.size ||
      actual.nlink !== 1
    )
      throw new Error("Output changed");
    data = await handle.readFile();
    if (data.length !== info.size) throw new Error("Output changed");
  } finally {
    await handle.close();
  }
  const id = randomUUID();
  const sha256 = createHash("sha256").update(data).digest("hex");
  const metadata = {
    kind,
    target,
    displayName,
    sizeBytes: data.length,
    sha256,
    createdAt: new Date().toISOString(),
  };
  const options = { flag: "wx", mode: 0o600 };
  await writeFile(join(dir, `${id}.bin`), data, options);
  await writeFile(join(dir, `${id}.tmp`), JSON.stringify(metadata), options);
  await rename(join(dir, `${id}.tmp`), join(dir, `${id}.json`));
  console.log(JSON.stringify({ id, displayName, sha256 }));
}
