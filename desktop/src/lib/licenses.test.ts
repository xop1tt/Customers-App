import { expect, test } from "vitest";

// Скрипт сборки на чистом JavaScript: путь в переменной, чтобы TypeScript не искал его типы.
const script = "../../scripts/licenses.cjs";
const { licenseAllowed, notices, sbom } = (await import(/* @vite-ignore */ script)).default;
const pkg = (name: string, license: string, texts: string[] = ["Текст"]) => ({ type: "cargo", name, version: "1.0.0", license, repository: "", texts });

test("распространять можно только с известной разрешающей лицензией", () => {
  for (const ok of ["MIT", "MIT/Apache-2.0", "GPL-3.0 OR MIT", "(MIT OR Apache-2.0) AND Unicode-3.0", "Apache-2.0 WITH LLVM-exception OR MIT", "Apache-2.0 AND ISC"]) expect(licenseAllowed(ok), ok).toBe(true);
  for (const bad of ["", "GPL-3.0", "MIT AND GPL-3.0", "(MIT OR ISC) AND AGPL-3.0", "Своя лицензия"]) expect(licenseAllowed(bad), bad).toBe(false);
});

test("одинаковый текст лицензии приводится один раз, пакеты без текста названы", () => {
  const text = notices([pkg("a", "MIT", ["Общий текст"]), pkg("b", "MIT", ["Общий текст"]), pkg("c", "ISC", [])]);
  expect(text.split("Общий текст")).toHaveLength(2);
  expect(text).toContain("a 1.0.0, b 1.0.0");
  expect(text).toMatch(/не приложили текст лицензии[^]*c 1\.0\.0/);
});

test("SBOM в формате CycloneDX и не меняется при том же составе", () => {
  const list = [pkg("a", "MIT/Apache-2.0")];
  const doc = JSON.parse(sbom(list, "1.2.3"));
  expect(doc).toMatchObject({ bomFormat: "CycloneDX", specVersion: "1.6", metadata: { component: { version: "1.2.3" } } });
  expect(doc.components[0]).toMatchObject({ purl: "pkg:cargo/a@1.0.0", licenses: [{ expression: "MIT OR Apache-2.0" }] });
  expect(doc.serialNumber).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(sbom(list, "1.2.3")).toBe(sbom(list, "1.2.3"));
});
