// Opens the locked job list that is on the site now, so the Mac and the cloud run share one history.
import { readFile } from "node:fs/promises";
import { pbkdf2Sync, createDecipheriv } from "node:crypto";
import { gunzipSync } from "node:zlib";

export const passcode = async () => (process.env.SITE_PASSCODE || await readFile(`${process.env.HOME}/.config/job-radar/site-passcode`, "utf8")).trim();
const open = (key, { iv, data }) => {
  const b = Buffer.from(data, "base64"), d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  d.setAuthTag(b.subarray(-16));
  return Buffer.concat([d.update(b.subarray(0, -16)), d.final()]);
};
export async function loadPublished(file) {
  try {
    const window = {};
    new Function("window", await readFile(file, "utf8"))(window);
    const E = window.JOBS_ENCRYPTED, k = E.keys[0];
    const plain = open(open(pbkdf2Sync(await passcode(), Buffer.from(k.salt, "base64"), E.iter, 32, "sha256"), k), E);
    return JSON.parse(E.gz ? gunzipSync(plain) : plain);
  } catch (e) { console.warn(`  ! couldn't open the published list (${e.code ?? e.message}); starting without it`); return null; }
}
