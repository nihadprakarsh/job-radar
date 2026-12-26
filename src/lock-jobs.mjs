// Locks the job list for the public site:  node lock-jobs.mjs <out-file>
// The passcode is in ~/.config/job-radar/site-passcode (on this Mac), and in the site repo's Actions secret SITE_PASSCODE for the cloud run. The list is encrypted with a random key,
// and that key is wrapped with the passcode. A 4-digit code keeps casual visitors out, not a determined one:
// the tracker stays under your own strong passphrase (encrypt.mjs).
import { readFile, writeFile } from "node:fs/promises";
import { pbkdf2Sync, randomBytes, createCipheriv } from "node:crypto";
import { gzipSync } from "node:zlib";
import { passcode } from "./published.mjs";

const out = process.argv[2];
const dir = new URL(".", import.meta.url).pathname;
const src = await readFile(`${dir}public/jobs.js`, "utf8");
const window = {};
new Function("window", src)(window);
const plain = JSON.stringify(window.JOB_DATA);
const ITER = 600000;
const seal = (key, data) => { const iv = randomBytes(12); const c = createCipheriv("aes-256-gcm", key, iv); const body = Buffer.concat([c.update(data), c.final(), c.getAuthTag()]); return { iv: iv.toString("base64"), data: body.toString("base64") }; };

const dataKey = randomBytes(32);
const sealed = seal(dataKey, gzipSync(plain, { level: 9 }));
const code = await passcode();
const salt = randomBytes(16);
const keys = [{ salt: salt.toString("base64"), ...seal(pbkdf2Sync(code, salt, ITER, 32, "sha256"), dataKey) }];
const published = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
await writeFile(out, `window.JOBS_ENCRYPTED = ${JSON.stringify({ v: 2, gz: 1, published, iter: ITER, ...sealed, keys })};\n`);
console.log(`lock: ${window.JOB_DATA.jobs.length} jobs locked with the site passcode`);
