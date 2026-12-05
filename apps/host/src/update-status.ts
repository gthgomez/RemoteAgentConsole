import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { type UpdateStatus, updateStatusSchema } from "@remote-agent-console/contracts";

export async function readUpdateStatus(path: string): Promise<UpdateStatus> {
  if (!isAbsolute(path)) throw new Error("Update status path must be absolute");
  const file = await open(path);
  try {
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 4096) throw new Error("Update status is too large");
    return updateStatusSchema.parse(JSON.parse(buffer.toString("utf8", 0, bytesRead)));
  } finally {
    await file.close();
  }
}
