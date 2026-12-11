import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const htmlPath = path.join(root, "Evince.html");
const appPath = path.join(root, "evince.js");
const cryptoPath = path.join(root, "scripts", "ctf-crypto.js");

function readRequired(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required file: ${path.relative(root, filePath)}`);
  }
  return fs.readFileSync(filePath, "utf8");
}

function assertIncludes(source, needle, label) {
  if (!source.includes(needle)) {
    throw new Error(`${label} is missing: ${needle}`);
  }
}

const html = readRequired(htmlPath);
const app = readRequired(appPath);
readRequired(cryptoPath);

assertIncludes(html, "<body>", "Evince.html");
assertIncludes(html, '<div id="root"></div>', "Evince.html");
assertIncludes(html, "./scripts/ctf-crypto.js", "Evince.html");
assertIncludes(html, "./evince.js", "Evince.html");
assertIncludes(html, "</html>", "Evince.html");
assertIncludes(app, "ReactDOM.createRoot", "evince.js");
assertIncludes(app, "function App", "evince.js");

if (html.indexOf("<body>") < html.indexOf("</style>")) {
  throw new Error("Evince.html body starts before the stylesheet closes.");
}

console.log("Evince smoke checks passed.");
