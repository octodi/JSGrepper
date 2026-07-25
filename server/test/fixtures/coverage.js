// One case per feature in the jswzl grid. Fabricated values only.

// ── Secrets ──────────────────────────────────────────────────────────────────
const aws = "AKIAIOSFODNN7EXAMPLE";
const gcp = "AIzaSyD-1234567890abcdefghijklmnopqrstu";
const keyName = { clientSecret: "Zx9Kq2Lm7Pv4Rt6Yw8Bn3Cd5Fg1Hj0Ik" };
const b64 = "TmljZVRyeUJ1dFRoaXNJc0FTZWNyZXRWYWx1ZUVuY29kZWRJbkJhc2U2NA==";
const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const guid = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

// ── Paths ────────────────────────────────────────────────────────────────────
const plainPath = "/assets/images/hero.png";
const queryString = "/search?q=term&page=2";
const apiPath = "/api/orders";
const apiVersionPath = "/api/v2/orders";

// ── GraphQL ──────────────────────────────────────────────────────────────────
const gqlQuery = `query GetUser($id: ID!) { user(id: $id) { id email } }`;
const gqlMutation = `mutation SetName($n: String!) { setName(name: $n) { ok } }`;
const gqlSub = `subscription OnTick { tick { at } }`;
const gqlFragment = `fragment UserBits on User { id email }`;

// ── Extensions ───────────────────────────────────────────────────────────────
const extXml = "/feeds/data.xml";
const extZip = "/downloads/archive.zip";
const extMd = "/docs/readme.md";
const extCsv = "/exports/report.csv";
const extJs = "/static/vendor.js";
const extYaml = "/config/app.yaml";

// ── Cryptographic key material ───────────────────────────────────────────────
const cert = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
const pubKey = "-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----";
const privKey = "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----";
const ecKey = "-----BEGIN EC PRIVATE KEY-----\nMHc\n-----END EC PRIVATE KEY-----";
const sshKey = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3Bl\n-----END OPENSSH PRIVATE KEY-----";
const csr = "-----BEGIN CERTIFICATE REQUEST-----\nMIIC\n-----END CERTIFICATE REQUEST-----";
const pgpPub = "-----BEGIN PGP PUBLIC KEY BLOCK-----\nmQEN\n-----END PGP PUBLIC KEY BLOCK-----";
const pgpPriv = "-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOY\n-----END PGP PRIVATE KEY BLOCK-----";

// ── Call patterns ────────────────────────────────────────────────────────────
fetch("/api/v1/things");
axios.post("/api/v1/things", body);
const xhr = new XMLHttpRequest();
xhr.open("PUT", "/api/v1/things/1");
$.ajax({ url: "/api/v1/legacy", type: "GET", dataType: "json" });

// ── Angular ──────────────────────────────────────────────────────────────────
angular.module("app", []).controller("MainCtrl", MainCtrl);
angular.module("app").service("AuthService", AuthService);
angular.module("app").factory("UserFactory", UserFactory);
angular.module("app").directive("myThing", myThing);
angular.module("app").constant("API_ROOT", "/api");
angular.module("app").component("userCard", {});
angular.module("app").config(function ($routeProvider) {
  $routeProvider.when("/admin/panel", { templateUrl: "admin.html", controller: "AdminCtrl" });
});

// ── Client behaviour ─────────────────────────────────────────────────────────
document.cookie = "sid=abc";
localStorage.setItem("authToken", jwt);
sessionStorage.getItem("csrf");
window.addEventListener("message", function (e) { handle(e.data.kind); });
window.onmessage = function (e) { route(e.data.action); };
window.parent.postMessage({ a: 1 }, "*");

// ── Object schemas ───────────────────────────────────────────────────────────
fetch("/api/v1/submit", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
const fetchOpts = { url: "/api/v1/opts", method: "PUT", credentials: "include", mode: "cors" };
const ajaxOpts = { url: "/api/v1/ajax", type: "POST", dataType: "json", success: onOk };
