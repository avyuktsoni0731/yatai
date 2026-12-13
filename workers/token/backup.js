// Backs up or restores the account database as Extended JSON, one file per
// collection. It picks the database the service uses (databaseName), so a
// connection string with no database name backs up "mycord", not "test".
//
// On the VPS:
//   cd /opt/yatai && set -a && . /etc/yatai.env && set +a
//   node backup.js                       # writes /root/yatai-backup-<date>/
//   node backup.js /some/folder          # writes there instead
//   node backup.js --restore <folder> <collection>
//
// A restore replaces every document in that one collection with the file's.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BSON, MongoClient } from "mongodb";
import { databaseName } from "./src/auth.js";

const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error("MONGODB_URI is not set. Load it first: set -a && . /etc/yatai.env && set +a");
  process.exit(1);
}
const name = databaseName(uri);
const client = await new MongoClient(uri).connect();
try {
  const db = client.db(name);
  if (process.argv[2] === "--restore") {
    const [folder, collection] = process.argv.slice(3);
    if (!folder || !collection) {
      throw new Error("usage: node backup.js --restore <folder> <collection>");
    }
    const rows = BSON.EJSON.parse(readFileSync(join(folder, `${collection}.json`), "utf8"), { relaxed: false });
    const target = db.collection(collection);
    await target.deleteMany({});
    if (rows.length) await target.insertMany(rows);
    console.log(`restored ${rows.length} documents into ${name}.${collection}`);
  } else {
    const folder = process.argv[2] || `/root/yatai-backup-${new Date().toISOString().slice(0, 10)}`;
    mkdirSync(folder, { recursive: true });
    console.log(`database: ${name}`);
    for (const { name: collection } of await db.listCollections().toArray()) {
      const rows = await db.collection(collection).find().toArray();
      writeFileSync(join(folder, `${collection}.json`), BSON.EJSON.stringify(rows, { relaxed: false }));
      console.log(`  ${collection}: ${rows.length}`);
    }
    console.log(`saved to ${folder}`);
  }
} finally {
  await client.close();
}
