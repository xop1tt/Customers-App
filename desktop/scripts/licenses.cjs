// Лицензии чужих компонентов и список состава программы (SBOM, CycloneDX 1.6).
//
//   node scripts/licenses.cjs <папка>
//
// Пишет в папку THIRD-PARTY-NOTICES.txt (его кладёт в установку Inno Setup) и customers.cdx.json (прикладывается к релизу).
// Состав берётся из Cargo.lock и package-lock.json, тексты лицензий — из самих скачанных пакетов. Сеть нужна только
// cargo, если пакеты ещё не скачаны. Неизвестная или запрещающая распространение лицензия — ошибка сборки.
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const TARGET = "x86_64-pc-windows-msvc";
const LICENSE_FILE = /^(licen[cs]e|copying|notice|copyright|unlicense)([-_.].*)?$/i;
// Лицензии, которые разрешают распространять программу вместе с компонентом, если приложить их текст.
const ALLOWED = new Set(["MIT", "MIT-0", "Apache-2.0", "BSD-1-Clause", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Zlib", "0BSD", "Unlicense", "CC0-1.0", "BSL-1.0", "MPL-2.0", "Unicode-3.0", "Unicode-DFS-2016", "OFL-1.1", "CDLA-Permissive-2.0", "OpenSSL", "blessing"]);

/** Хватает ли разрешённых лицензий: «A OR B» — любой, «A AND B» — всех. Скобки поддерживаются. */
function licenseAllowed(expression) {
  const tokens = expression.replace(/\//g, " OR ").match(/\(|\)|[^\s()]+/g) ?? [];
  let i = 0;
  const atom = () => {
    if (tokens[i] === "(") {
      i += 1;
      const inner = or();
      i += 1;
      return inner;
    }
    const ok = ALLOWED.has(tokens[i]);
    i += 1;
    if (tokens[i] === "WITH") i += 2; // исключение только расширяет разрешения
    return ok;
  };
  const and = () => {
    let ok = atom();
    while (tokens[i] === "AND") { i += 1; ok = atom() && ok; }
    return ok;
  };
  const or = () => {
    let ok = and();
    while (tokens[i] === "OR") { i += 1; ok = and() || ok; }
    return ok;
  };
  return tokens.length > 0 && or() && i >= tokens.length;
}

function licenseTexts(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && LICENSE_FILE.test(e.name))
    .map((e) => fs.readFileSync(path.join(dir, e.name), "utf8").replace(/\r\n/g, "\n").trim())
    .filter(Boolean);
}

/** Пакеты Rust, которые попадают в Customers.exe под Windows: обычные зависимости и исходники OpenSSL. */
function rustPackages() {
  const args = ["metadata", "--locked", "--format-version", "1", "--filter-platform", TARGET, "--manifest-path", path.join(root, "src-tauri/Cargo.toml")];
  const meta = JSON.parse(execFileSync("cargo", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] }));
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const seen = new Set();
  const queue = [meta.resolve.root];
  while (queue.length) {
    const id = queue.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const d of nodes.get(id).deps) {
      const linked = d.dep_kinds.some((k) => k.kind === null) || packages.get(d.pkg).name === "openssl-src";
      if (linked) queue.push(d.pkg);
    }
  }
  seen.delete(meta.resolve.root);
  return [...seen].map((id) => {
    const p = packages.get(id);
    const dir = path.dirname(p.manifest_path);
    const texts = licenseTexts(dir);
    if (p.license_file && !texts.length) texts.push(fs.readFileSync(path.join(dir, p.license_file), "utf8").trim());
    return { type: "cargo", name: p.name, version: p.version, license: p.license ?? "", repository: p.repository ?? "", texts };
  });
}

/** Пакеты npm из package-lock.json, кроме нужных только для разработки. */
function npmPackages() {
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  return Object.entries(lock.packages)
    .filter(([p, info]) => p && !info.dev && !info.devOptional && !info.optional)
    .map(([p, info]) => {
      const dir = path.join(root, p);
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      const repository = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url ?? "";
      return { type: "npm", name: p.split("node_modules/").pop(), version: info.version, license: pkg.license ?? "", repository, texts: licenseTexts(dir) };
    });
}

/** Библиотеки на C внутри пакетов Rust: у них свои лицензии. */
function bundledLibraries(rust) {
  const extra = path.join(root, "licenses");
  const openssl = rust.find((p) => p.name === "openssl-src");
  const sqlite = rust.find((p) => p.name === "libsqlite3-sys");
  const text = (f) => [fs.readFileSync(path.join(extra, f), "utf8").trim()];
  return [
    openssl && { type: "generic", name: "openssl", version: openssl.version.split("+")[1] ?? openssl.version, license: "Apache-2.0", repository: "https://www.openssl.org", texts: text("OpenSSL.txt") },
    sqlite && { type: "generic", name: "sqlcipher", version: `libsqlite3-sys-${sqlite.version}`, license: "BSD-3-Clause", repository: "https://www.zetetic.net/sqlcipher", texts: text("SQLCipher.txt") },
  ].filter(Boolean);
}

function notices(list) {
  const groups = new Map();
  const missing = [];
  for (const p of list) {
    if (!p.texts.length) missing.push(p);
    for (const t of p.texts) groups.set(t, [...(groups.get(t) ?? []), p]);
  }
  const label = (p) => `${p.name} ${p.version}`;
  const line = "=".repeat(100);
  return [
    "Customers: лицензии сторонних компонентов / Third-party notices",
    "",
    "В программу входят перечисленные ниже компоненты. Они принадлежат своим авторам и распространяются на условиях",
    "своих лицензий; тексты приведены ниже. The components listed below belong to their respective authors.",
    "",
    ...list.map((p) => `${label(p)}  (${p.license})  ${p.repository}`.trimEnd()),
    "",
    ...(missing.length ? ["В этих пакетах авторы не приложили текст лицензии; действует лицензия, указанная в списке выше:", missing.map(label).join(", "), ""] : []),
    ...[...groups.entries()].flatMap(([t, used]) => [line, used.map(label).join(", "), line, "", t, ""]),
  ].join("\r\n").replace(/\r?\n/g, "\r\n");
}

function sbom(list, version) {
  const purl = (p) => `pkg:${p.type}/${p.name.split("/").map(encodeURIComponent).join("/")}@${encodeURIComponent(p.version)}`;
  const body = {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    version: 1,
    metadata: { component: { type: "application", "bom-ref": "customers", name: "Customers", version } },
    components: list.map((p) => ({
      type: "library",
      "bom-ref": purl(p),
      name: p.name,
      version: p.version,
      purl: purl(p),
      licenses: [{ expression: p.license.replace(/\//g, " OR ") }],
    })),
  };
  // Номер выводится из содержимого: одинаковый состав даёт одинаковый файл.
  const h = crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
  const variant = ((parseInt(h[16], 16) & 3) | 8).toString(16);
  const serialNumber = `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
  return JSON.stringify({ bomFormat: body.bomFormat, specVersion: body.specVersion, serialNumber, ...body }, null, 2);
}

function main(out) {
  const rust = rustPackages();
  const list = [...rust, ...npmPackages(), ...bundledLibraries(rust)].sort((a, b) => (`${a.name}@${a.version}` < `${b.name}@${b.version}` ? -1 : 1));
  const bad = list.filter((p) => !licenseAllowed(p.license));
  if (bad.length) {
    console.error(`Лицензия не проверена: ${bad.map((p) => `${p.name} ${p.version} (${p.license || "не указана"})`).join(", ")}`);
    process.exit(1);
  }
  const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "THIRD-PARTY-NOTICES.txt"), `\uFEFF${notices(list)}`);
  fs.writeFileSync(path.join(out, "customers.cdx.json"), sbom(list, version));
  console.log(`Компонентов: ${list.length}, без текста лицензии в пакете: ${list.filter((p) => !p.texts.length).length}`);
}

if (require.main === module) {
  if (!process.argv[2]) {
    console.error("Укажите папку: node scripts/licenses.cjs <папка>");
    process.exit(2);
  }
  main(path.resolve(process.argv[2]));
}

module.exports = { licenseAllowed, notices, sbom };
