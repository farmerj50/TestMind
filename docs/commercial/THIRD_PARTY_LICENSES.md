# Third-party dependency licenses (inventory)

Generated read-only on 2026-12-01 with `pnpm licenses list --prod --json` at the monorepo root (npm production dependencies of all workspace packages). **This inventory is informational and is not legal advice.** It is separate from TestMind's own commercial terms: TestMind's license grants cannot relicense these components, and obligations below (attribution, NOTICE files, license text distribution) apply to any redistribution of TestMind software that includes them.

## Not covered by this scan (must be inventoried before any distribution)

- Container base image OS packages (Debian `node:20-bullseye-slim`) - use an SBOM tool (e.g. syft) on the built image.
- Playwright-downloaded browser binaries (Chromium, Firefox, WebKit) and their bundled third-party code.
- External security tools invoked by security modules (e.g. scanner binaries), Python packages used by pytest / Python Script adapters, and anything installed at runtime in sandboxes.
- Development-only dependencies (not shipped in production images, but relevant if source is distributed).

## Summary

| License | Packages |
|---|---|
| MIT | 471 |
| Apache-2.0 | 46 |
| ISC | 37 |
| BSD-3-Clause | 13 |
| BSD-2-Clause | 13 |
| BlueOak-1.0.0 | 7 |
| MIT-0 | 1 |
| CC-BY-3.0 | 1 |
| CC0-1.0 | 1 |
| 0BSD | 1 |
| (MIT OR CC0-1.0) | 1 |

Total: 592 packages. No copyleft (GPL/LGPL/AGPL/MPL) licenses were reported in this production npm tree; CC-BY-3.0 (spdx-exceptions, data) requires attribution.

## Packages

| Package | Version(s) | License |
|---|---|---|
| @alloc/quick-lru | 5.2.0 | MIT |
| @babel/code-frame | 7.29.0 | MIT |
| @babel/helper-validator-identifier | 7.28.5 | MIT |
| @clerk/backend | 1.13.8 | MIT |
| @clerk/clerk-react | 5.60.0 | MIT |
| @clerk/fastify | 1.0.51 | MIT |
| @clerk/shared | 2.9.0, 3.44.0 | MIT |
| @clerk/types | 4.25.0 | MIT |
| @colors/colors | 1.5.0 | MIT |
| @cucumber/ci-environment | 13.0.0 | MIT |
| @cucumber/cucumber | 12.7.0 | MIT |
| @cucumber/cucumber-expressions | 19.0.0 | MIT |
| @cucumber/gherkin | 38.0.0 | MIT |
| @cucumber/gherkin-streams | 6.0.0 | MIT |
| @cucumber/gherkin-utils | 11.0.0 | MIT |
| @cucumber/html-formatter | 23.0.0 | MIT |
| @cucumber/junit-xml-formatter | 0.9.0 | MIT |
| @cucumber/message-streams | 4.0.1 | MIT |
| @cucumber/messages | 32.0.1 | MIT |
| @cucumber/pretty-formatter | 1.0.1 | MIT |
| @cucumber/query | 14.7.0 | MIT |
| @cucumber/tag-expressions | 9.1.0 | MIT |
| @esbuild/win32-x64 | 0.27.3 | MIT |
| @faker-js/faker | 10.3.0 | MIT |
| @fastify/accept-negotiator | 1.1.0 | MIT |
| @fastify/ajv-compiler | 3.6.0 | MIT |
| @fastify/cors | 8.5.0 | MIT |
| @fastify/error | 3.4.1 | MIT |
| @fastify/fast-json-stringify-compiler | 4.3.0 | MIT |
| @fastify/merge-json-schemas | 0.1.1 | MIT |
| @fastify/send | 2.1.0 | MIT |
| @fastify/static | 6.12.0 | MIT |
| @fastify/websocket | 10.0.1 | MIT |
| @hono/node-server | 1.19.9 | MIT |
| @ioredis/commands | 1.5.0 | MIT |
| @isaacs/cliui | 8.0.2 | ISC |
| @jridgewell/gen-mapping | 0.3.13 | MIT |
| @jridgewell/resolve-uri | 3.1.2 | MIT |
| @jridgewell/sourcemap-codec | 1.5.5 | MIT |
| @jridgewell/trace-mapping | 0.3.31 | MIT |
| @lukeed/ms | 2.0.2 | MIT |
| @modelcontextprotocol/sdk | 1.26.0 | MIT |
| @monaco-editor/loader | 1.7.0 | MIT |
| @monaco-editor/react | 4.7.0 | MIT |
| @msgpackr-extract/msgpackr-extract-win32-x64 | 3.0.3 | MIT |
| @nodelib/fs.scandir | 2.1.5 | MIT |
| @nodelib/fs.stat | 2.0.5 | MIT |
| @nodelib/fs.walk | 1.2.8 | MIT |
| @octokit/auth-app | 8.2.0 | MIT |
| @octokit/auth-oauth-app | 9.0.3 | MIT |
| @octokit/auth-oauth-device | 8.0.3 | MIT |
| @octokit/auth-oauth-user | 6.0.2 | MIT |
| @octokit/auth-token | 6.0.0 | MIT |
| @octokit/core | 7.0.6 | MIT |
| @octokit/endpoint | 11.0.2 | MIT |
| @octokit/graphql | 9.0.3 | MIT |
| @octokit/oauth-authorization-url | 8.0.0 | MIT |
| @octokit/oauth-methods | 6.0.2 | MIT |
| @octokit/openapi-types | 27.0.0 | MIT |
| @octokit/plugin-paginate-rest | 14.0.0 | MIT |
| @octokit/plugin-request-log | 6.0.0 | MIT |
| @octokit/plugin-rest-endpoint-methods | 17.0.0 | MIT |
| @octokit/request | 10.0.7 | MIT |
| @octokit/request-error | 7.1.0 | MIT |
| @octokit/rest | 22.0.1 | MIT |
| @octokit/types | 16.0.0 | MIT |
| @openai/agents | 0.1.11 | MIT |
| @openai/agents-core | 0.1.11 | MIT |
| @openai/agents-openai | 0.1.11 | MIT |
| @openai/agents-realtime | 0.1.11 | MIT |
| @pinojs/redact | 0.4.0 | MIT |
| @pkgjs/parseargs | 0.11.0 | MIT |
| @playwright/test | 1.58.2 | Apache-2.0 |
| @prisma/client | 6.19.2 | Apache-2.0 |
| @prisma/config | 6.19.2 | Apache-2.0 |
| @prisma/debug | 6.19.2 | Apache-2.0 |
| @prisma/engines | 6.19.2 | Apache-2.0 |
| @prisma/engines-version | 7.1.1-3.c2990dca591cba766e3b7ef5d9e8a84796e47ab7 | Apache-2.0 |
| @prisma/fetch-engine | 6.19.2 | Apache-2.0 |
| @prisma/get-platform | 6.19.2 | Apache-2.0 |
| @radix-ui/primitive | 1.1.3 | MIT |
| @radix-ui/react-accordion | 1.2.12 | MIT |
| @radix-ui/react-collapsible | 1.1.12 | MIT |
| @radix-ui/react-collection | 1.1.7 | MIT |
| @radix-ui/react-compose-refs | 1.1.2 | MIT |
| @radix-ui/react-context | 1.1.2 | MIT |
| @radix-ui/react-direction | 1.1.1 | MIT |
| @radix-ui/react-id | 1.1.1 | MIT |
| @radix-ui/react-presence | 1.1.5 | MIT |
| @radix-ui/react-primitive | 2.1.3 | MIT |
| @radix-ui/react-slot | 1.2.3, 1.2.4 | MIT |
| @radix-ui/react-use-controllable-state | 1.2.2 | MIT |
| @radix-ui/react-use-effect-event | 0.0.2 | MIT |
| @radix-ui/react-use-layout-effect | 1.1.1 | MIT |
| @sec-ant/readable-stream | 0.4.1 | MIT |
| @sindresorhus/merge-streams | 4.0.0 | MIT |
| @standard-schema/spec | 1.1.0 | MIT |
| @teppeis/multimaps | 3.0.0 | MIT |
| @types/d3-color | 3.1.3 | MIT |
| @types/d3-drag | 3.0.7 | MIT |
| @types/d3-interpolate | 3.0.4 | MIT |
| @types/d3-selection | 3.0.12 | MIT |
| @types/d3-transition | 3.0.9 | MIT |
| @types/d3-zoom | 3.0.9 | MIT |
| @types/node | 18.19.130, 24.10.13 | MIT |
| @types/node-fetch | 2.6.13 | MIT |
| @types/normalize-package-data | 2.4.4 | MIT |
| @types/react | 19.2.14 | MIT |
| @types/react-dom | 19.2.3 | MIT |
| @types/ws | 8.18.1 | MIT |
| @xyflow/react | 12.11.1 | MIT |
| @xyflow/system | 0.0.78 | MIT |
| abort-controller | 3.0.0 | MIT |
| abstract-logging | 2.0.1 | MIT |
| accepts | 2.0.0 | MIT |
| adler-32 | 1.3.1 | Apache-2.0 |
| agentkeepalive | 4.6.0 | MIT |
| ajv | 8.17.1 | MIT |
| ajv-formats | 2.1.1, 3.0.1 | MIT |
| allure-commandline | 2.36.0 | Apache-2.0 |
| allure-js-commons | 3.4.5 | Apache-2.0 |
| allure-playwright | 3.4.5 | Apache-2.0 |
| ansi-regex | 4.1.1, 5.0.1, 6.2.2 | MIT |
| ansi-styles | 4.3.0, 5.2.0 | MIT |
| any-promise | 1.3.0 | MIT |
| anymatch | 3.1.3 | ISC |
| archiver | 7.0.1 | MIT |
| archiver-utils | 5.0.2 | MIT |
| arg | 5.0.2 | MIT |
| assertion-error-formatter | 3.0.0 | MIT |
| async | 3.2.6 | MIT |
| asynckit | 0.4.0 | MIT |
| atomic-sleep | 1.0.0 | MIT |
| avvio | 8.4.0 | MIT |
| b4a | 1.7.3 | Apache-2.0 |
| balanced-match | 1.0.2, 4.0.4 | MIT |
| bare-events | 2.8.2 | Apache-2.0 |
| base64-js | 1.5.1 | MIT |
| before-after-hook | 4.0.0 | Apache-2.0 |
| binary-extensions | 2.3.0 | MIT |
| body-parser | 2.2.2 | MIT |
| boolbase | 1.0.0 | ISC |
| brace-expansion | 2.0.2, 5.0.4 | MIT |
| braces | 3.0.3 | MIT |
| buffer | 6.0.3 | MIT |
| buffer-crc32 | 1.0.0 | MIT |
| buffer-from | 1.1.2 | MIT |
| bullmq | 5.55.0 | MIT |
| bytes | 3.1.2 | MIT |
| c12 | 3.1.0 | MIT |
| call-bind-apply-helpers | 1.0.2 | MIT |
| call-bound | 1.0.4 | MIT |
| camelcase-css | 2.0.1 | MIT |
| capital-case | 1.0.4 | MIT |
| cfb | 1.2.2 | Apache-2.0 |
| chalk | 4.1.2 | MIT |
| charenc | 0.0.2 | BSD-3-Clause |
| cheerio | 1.2.0 | MIT |
| cheerio-select | 2.1.0 | BSD-2-Clause |
| chokidar | 3.6.0, 4.0.3 | MIT |
| citty | 0.1.6, 0.2.0 | MIT |
| class-transformer | 0.5.1 | MIT |
| class-variance-authority | 0.7.1 | Apache-2.0 |
| classcat | 5.0.5 | MIT |
| cli-table3 | 0.6.5 | MIT |
| clsx | 2.1.1 | MIT |
| cluster-key-slot | 1.1.2 | Apache-2.0 |
| codepage | 1.15.0 | Apache-2.0 |
| color-convert | 2.0.1 | MIT |
| color-name | 1.1.4 | MIT |
| combined-stream | 1.0.8 | MIT |
| commander | 4.1.1, 14.0.0, 14.0.2, 14.0.3 | MIT |
| compress-commons | 6.0.2 | MIT |
| confbox | 0.2.4 | MIT |
| consola | 3.4.2 | MIT |
| content-disposition | 0.5.4, 1.0.1 | MIT |
| content-type | 1.0.5 | MIT |
| cookie | 0.5.0, 0.7.2, 1.1.1 | MIT |
| cookie-signature | 1.2.2 | MIT |
| cookies | 0.8.0 | MIT |
| core-util-is | 1.0.3 | MIT |
| cors | 2.8.6 | MIT |
| crc-32 | 1.2.2 | Apache-2.0 |
| crc32-stream | 6.0.0 | MIT |
| cron-parser | 4.9.0 | MIT |
| cross-spawn | 7.0.6 | MIT |
| crypt | 0.0.2 | BSD-3-Clause |
| css-select | 5.2.2 | BSD-2-Clause |
| css-what | 6.2.2 | BSD-2-Clause |
| cssesc | 3.0.0 | MIT |
| csstype | 3.1.1, 3.1.3, 3.2.3 | MIT |
| d3-color | 3.1.1 | ISC |
| d3-dispatch | 3.0.2 | ISC |
| d3-drag | 3.0.1 | ISC |
| d3-ease | 3.0.2 | BSD-3-Clause |
| d3-interpolate | 3.0.2 | ISC |
| d3-selection | 3.0.1 | ISC |
| d3-timer | 3.0.2 | ISC |
| d3-transition | 3.0.2 | ISC |
| d3-zoom | 3.0.1 | ISC |
| debug | 4.4.3 | MIT |
| deepmerge-ts | 7.1.5 | BSD-3-Clause |
| defu | 6.1.4 | MIT |
| delayed-stream | 1.0.0 | MIT |
| denque | 2.1.0 | Apache-2.0 |
| depd | 2.0.0 | MIT |
| dequal | 2.0.3 | MIT |
| destr | 2.0.5 | MIT |
| detect-libc | 2.1.2 | Apache-2.0 |
| didyoumean | 1.2.2 | Apache-2.0 |
| diff | 4.0.4, 5.2.2 | BSD-3-Clause |
| dlv | 1.1.3 | MIT |
| dom-serializer | 2.0.0 | MIT |
| domelementtype | 2.3.0 | BSD-2-Clause |
| domhandler | 5.0.3 | BSD-2-Clause |
| domutils | 3.2.2 | BSD-2-Clause |
| dot-case | 3.0.4 | MIT |
| dotenv | 16.6.1 | BSD-2-Clause |
| dunder-proto | 1.0.1 | MIT |
| duplexify | 4.1.3 | MIT |
| eastasianwidth | 0.2.0 | MIT |
| ee-first | 1.1.1 | MIT |
| effect | 3.18.4 | MIT |
| emoji-regex | 8.0.0, 9.2.2 | MIT |
| empathic | 2.0.0 | MIT |
| encodeurl | 2.0.0 | MIT |
| encoding-sniffer | 0.2.1 | MIT |
| end-of-stream | 1.4.5 | MIT |
| entities | 4.5.0, 6.0.1, 7.0.1 | BSD-2-Clause |
| error-stack-parser | 2.1.4 | MIT |
| es-define-property | 1.0.1 | MIT |
| es-errors | 1.3.0 | MIT |
| es-object-atoms | 1.1.1 | MIT |
| es-set-tostringtag | 2.1.0 | MIT |
| esbuild | 0.27.3 | MIT |
| escape-html | 1.0.3 | MIT |
| escape-string-regexp | 1.0.5 | MIT |
| etag | 1.8.1 | MIT |
| event-target-shim | 5.0.1 | MIT |
| events | 3.3.0 | MIT |
| events-universal | 1.0.1 | Apache-2.0 |
| eventsource | 3.0.7 | MIT |
| eventsource-parser | 3.0.6 | MIT |
| execa | 9.6.1 | MIT |
| express | 5.2.1 | MIT |
| express-rate-limit | 8.2.1 | MIT |
| exsolve | 1.0.8 | MIT |
| faker | 6.6.6 | MIT |
| fast-check | 3.23.2 | MIT |
| fast-content-type-parse | 1.1.0, 3.0.0 | MIT |
| fast-decode-uri-component | 1.0.1 | MIT |
| fast-deep-equal | 3.1.3 | MIT |
| fast-fifo | 1.3.2 | MIT |
| fast-glob | 3.3.3 | MIT |
| fast-json-stringify | 5.16.1 | MIT |
| fast-querystring | 1.1.2 | MIT |
| fast-uri | 2.4.0 | MIT |
| fast-uri | 3.1.0 | BSD-3-Clause |
| fastify | 4.29.1 | MIT |
| fastify-plugin | 4.5.1 | MIT |
| fastq | 1.20.1 | ISC |
| fdir | 6.5.0 | MIT |
| figures | 3.2.0, 6.1.0 | MIT |
| fill-range | 7.1.1 | MIT |
| finalhandler | 2.1.1 | MIT |
| find-my-way | 8.2.2 | MIT |
| find-up-simple | 1.0.1 | MIT |
| foreground-child | 3.3.1 | ISC |
| form-data | 4.0.5 | MIT |
| form-data-encoder | 1.7.2 | MIT |
| formdata-node | 4.4.1 | MIT |
| forwarded | 0.2.0 | MIT |
| frac | 1.1.2 | Apache-2.0 |
| framer-motion | 12.34.0 | MIT |
| fresh | 2.0.0 | MIT |
| fs-extra | 11.3.3 | MIT |
| fs.realpath | 1.0.0 | ISC |
| function-bind | 1.1.2 | MIT |
| get-intrinsic | 1.3.0 | MIT |
| get-proto | 1.0.1 | MIT |
| get-stream | 9.0.1 | MIT |
| get-tsconfig | 4.13.6 | MIT |
| giget | 2.0.0 | MIT |
| glob | 8.1.0, 10.5.0 | ISC |
| glob | 13.0.6 | BlueOak-1.0.0 |
| glob-parent | 5.1.2, 6.0.2 | ISC |
| glob-to-regexp | 0.4.1 | BSD-2-Clause |
| global-dirs | 3.0.1 | MIT |
| globby | 15.0.0 | MIT |
| gopd | 1.2.0 | MIT |
| graceful-fs | 4.2.11 | ISC |
| has-ansi | 4.0.1 | MIT |
| has-flag | 4.0.0 | MIT |
| has-symbols | 1.1.0 | MIT |
| has-tostringtag | 1.0.2 | MIT |
| hasown | 2.0.2 | MIT |
| hono | 4.11.9 | MIT |
| hosted-git-info | 9.0.2 | ISC |
| htmlparser2 | 10.1.0 | MIT |
| http-errors | 2.0.0, 2.0.1 | MIT |
| human-signals | 8.0.1 | Apache-2.0 |
| humanize-ms | 1.2.1 | MIT |
| iconv-lite | 0.6.3, 0.7.2 | MIT |
| ieee754 | 1.2.1 | BSD-3-Clause |
| ignore | 7.0.5 | MIT |
| indent-string | 4.0.0 | MIT |
| index-to-position | 1.2.0 | MIT |
| inflight | 1.0.6 | ISC |
| inherits | 2.0.4 | ISC |
| ini | 2.0.0 | ISC |
| invariant | 2.2.4 | MIT |
| ioredis | 5.9.2 | MIT |
| ip-address | 10.0.1 | MIT |
| ipaddr.js | 1.9.1 | MIT |
| is-binary-path | 2.1.0 | MIT |
| is-buffer | 1.1.6 | MIT |
| is-core-module | 2.16.1 | MIT |
| is-extglob | 2.1.1 | MIT |
| is-fullwidth-code-point | 3.0.0 | MIT |
| is-glob | 4.0.3 | MIT |
| is-installed-globally | 0.4.0 | MIT |
| is-number | 7.0.0 | MIT |
| is-path-inside | 3.0.3 | MIT |
| is-plain-obj | 4.1.0 | MIT |
| is-promise | 4.0.0 | MIT |
| is-stream | 2.0.1, 4.0.1 | MIT |
| is-unicode-supported | 2.1.0 | MIT |
| isarray | 1.0.0 | MIT |
| isexe | 2.0.0 | ISC |
| jackspeak | 3.4.3 | BlueOak-1.0.0 |
| jiti | 1.21.7, 2.6.1 | MIT |
| jose | 6.1.3 | MIT |
| js-cookie | 3.0.5 | MIT |
| js-tokens | 4.0.0 | MIT |
| json-schema-ref-resolver | 1.0.1 | MIT |
| json-schema-traverse | 1.0.0 | MIT |
| json-schema-typed | 8.0.2 | BSD-2-Clause |
| jsonfile | 6.2.0 | MIT |
| keygrip | 1.1.0 | MIT |
| knuth-shuffle-seeded | 1.0.6 | Apache-2.0 |
| lazystream | 1.0.1 | MIT |
| light-my-request | 5.14.0 | BSD-3-Clause |
| lilconfig | 3.1.3 | MIT |
| lines-and-columns | 1.2.4 | MIT |
| lodash | 4.17.23 | MIT |
| lodash.defaults | 4.2.0 | MIT |
| lodash.isarguments | 3.1.0 | MIT |
| lodash.merge | 4.6.2 | MIT |
| lodash.mergewith | 4.6.2 | MIT |
| lodash.sortby | 4.7.0 | MIT |
| loose-envify | 1.4.0 | MIT |
| lower-case | 2.0.2 | MIT |
| lru-cache | 10.4.3 | ISC |
| lru-cache | 11.2.7 | BlueOak-1.0.0 |
| lucide-react | 0.544.0 | ISC |
| luxon | 3.7.2 | MIT |
| map-obj | 4.3.0 | MIT |
| math-intrinsics | 1.1.0 | MIT |
| md5 | 2.3.0 | BSD-3-Clause |
| media-typer | 1.1.0 | MIT |
| merge-descriptors | 2.0.0 | MIT |
| merge2 | 1.4.1 | MIT |
| micromatch | 4.0.8 | MIT |
| mime | 3.0.0 | MIT |
| mime-db | 1.52.0, 1.54.0 | MIT |
| mime-types | 2.1.35, 3.0.2 | MIT |
| minimatch | 5.1.6, 9.0.5 | ISC |
| minimatch | 10.2.4 | BlueOak-1.0.0 |
| minipass | 7.1.3 | BlueOak-1.0.0 |
| mkdirp | 3.0.1 | MIT |
| mnemonist | 0.39.6 | MIT |
| monaco-editor | 0.52.2 | MIT |
| motion-dom | 12.34.0 | MIT |
| motion-utils | 12.29.2 | MIT |
| ms | 2.1.3 | MIT |
| msgpackr | 1.11.8 | MIT |
| msgpackr-extract | 3.0.3 | MIT |
| mz | 2.7.0 | MIT |
| nanoid | 3.3.11 | MIT |
| negotiator | 1.0.0 | MIT |
| no-case | 3.0.4 | MIT |
| node-abort-controller | 3.1.1 | MIT |
| node-domexception | 1.0.0 | MIT |
| node-fetch | 2.7.0 | MIT |
| node-fetch-native | 1.6.7 | MIT |
| node-gyp-build-optional-packages | 5.2.2 | MIT |
| nodemailer | 6.10.1 | MIT-0 |
| normalize-package-data | 8.0.0 | BSD-2-Clause |
| normalize-path | 3.0.0 | MIT |
| npm-run-path | 6.0.0 | MIT |
| nth-check | 2.1.1 | BSD-2-Clause |
| nypm | 0.6.5 | MIT |
| object-assign | 4.1.1 | MIT |
| object-hash | 3.0.0 | MIT |
| object-inspect | 1.13.4 | MIT |
| obliterator | 2.0.5 | MIT |
| ohash | 2.0.11 | MIT |
| on-exit-leak-free | 2.1.2 | MIT |
| on-finished | 2.4.1 | MIT |
| once | 1.4.0 | ISC |
| openai | 4.104.0, 5.23.2, 6.21.0 | Apache-2.0 |
| p-limit | 3.1.0 | MIT |
| package-json-from-dist | 1.0.1 | BlueOak-1.0.0 |
| pad-right | 0.2.2 | MIT |
| parse-json | 8.3.0 | MIT |
| parse-ms | 4.0.0 | MIT |
| parse5 | 7.3.0 | MIT |
| parse5-htmlparser2-tree-adapter | 7.1.0 | MIT |
| parse5-parser-stream | 7.1.2 | MIT |
| parseurl | 1.3.3 | MIT |
| patchright | 1.62.2 | Apache-2.0 |
| patchright-core | 1.62.2 | Apache-2.0 |
| path-key | 3.1.1, 4.0.0 | MIT |
| path-parse | 1.0.7 | MIT |
| path-scurry | 1.11.1, 2.0.2 | BlueOak-1.0.0 |
| path-to-regexp | 8.3.0 | MIT |
| path-type | 6.0.0 | MIT |
| pathe | 2.0.3 | MIT |
| perfect-debounce | 1.0.0 | MIT |
| picocolors | 1.1.1 | ISC |
| picomatch | 2.3.1, 4.0.3 | MIT |
| pify | 2.3.0 | MIT |
| pino | 9.14.0 | MIT |
| pino-abstract-transport | 2.0.0 | MIT |
| pino-std-serializers | 7.1.0 | MIT |
| pirates | 4.0.7 | MIT |
| pkce-challenge | 5.0.1 | MIT |
| pkg-types | 2.3.0 | MIT |
| playwright | 1.58.2 | Apache-2.0 |
| playwright-core | 1.58.2 | Apache-2.0 |
| postcss | 8.5.6 | MIT |
| postcss-import | 15.1.0 | MIT |
| postcss-js | 4.1.0 | MIT |
| postcss-load-config | 6.0.1 | MIT |
| postcss-nested | 6.2.0 | MIT |
| postcss-selector-parser | 6.1.2 | MIT |
| postcss-value-parser | 4.2.0 | MIT |
| pretty-ms | 9.3.0 | MIT |
| prisma | 6.19.2 | Apache-2.0 |
| process | 0.11.10 | MIT |
| process-nextick-args | 2.0.1 | MIT |
| process-warning | 3.0.0, 5.0.0 | MIT |
| progress | 2.0.3 | MIT |
| property-expr | 2.0.6 | MIT |
| proxy-addr | 2.0.7 | MIT |
| pure-rand | 6.1.0 | MIT |
| qs | 6.14.1 | BSD-3-Clause |
| queue-microtask | 1.2.3 | MIT |
| quick-format-unescaped | 4.0.4 | MIT |
| range-parser | 1.2.1 | MIT |
| raw-body | 3.0.2 | MIT |
| rc9 | 2.1.2 | MIT |
| react | 19.2.4 | MIT |
| react-dom | 19.2.4 | MIT |
| react-fast-compare | 3.2.2 | MIT |
| react-helmet-async | 3.0.0 | Apache-2.0 |
| react-router | 7.13.0 | MIT |
| react-router-dom | 7.13.0 | MIT |
| read-cache | 1.0.0 | MIT |
| read-package-up | 12.0.0 | MIT |
| read-pkg | 10.1.0 | MIT |
| readable-stream | 2.3.8, 3.6.2, 4.7.0 | MIT |
| readdir-glob | 1.1.3 | Apache-2.0 |
| readdirp | 3.6.0, 4.1.2 | MIT |
| real-require | 0.2.0 | MIT |
| redis-errors | 1.2.0 | MIT |
| redis-parser | 3.0.0 | MIT |
| reflect-metadata | 0.2.2 | Apache-2.0 |
| regexp-match-indices | 1.0.2 | Apache-2.0 |
| regexp-tree | 0.1.27 | MIT |
| repeat-string | 1.6.1 | MIT |
| require-from-string | 2.0.2 | MIT |
| resolve | 1.22.11 | MIT |
| resolve-pkg-maps | 1.0.0 | MIT |
| ret | 0.4.3 | MIT |
| reusify | 1.1.0 | MIT |
| rfdc | 1.4.1 | MIT |
| router | 2.2.0 | MIT |
| run-parallel | 1.2.0 | MIT |
| safe-buffer | 5.1.2, 5.2.1 | MIT |
| safe-regex2 | 3.1.0 | MIT |
| safe-stable-stringify | 2.5.0 | MIT |
| safer-buffer | 2.1.2 | MIT |
| saxes | 6.0.0 | ISC |
| scheduler | 0.27.0 | MIT |
| secure-json-parse | 2.7.0 | BSD-3-Clause |
| seed-random | 2.2.0 | MIT |
| semver | 7.7.4 | ISC |
| send | 1.2.1 | MIT |
| serve-static | 2.2.1 | MIT |
| set-cookie-parser | 2.7.2 | MIT |
| setprototypeof | 1.2.0 | ISC |
| shallowequal | 1.1.0 | MIT |
| shebang-command | 2.0.0 | MIT |
| shebang-regex | 3.0.0 | MIT |
| side-channel | 1.1.0 | MIT |
| side-channel-list | 1.0.0 | MIT |
| side-channel-map | 1.0.1 | MIT |
| side-channel-weakmap | 1.0.2 | MIT |
| signal-exit | 4.1.0 | ISC |
| slash | 5.1.0 | MIT |
| snake-case | 3.0.4 | MIT |
| snakecase-keys | 5.4.4 | MIT |
| sonic-boom | 4.2.1 | MIT |
| sonner | 2.0.7 | MIT |
| source-map | 0.6.1 | BSD-3-Clause |
| source-map-js | 1.2.1 | BSD-3-Clause |
| source-map-support | 0.5.21 | MIT |
| spdx-correct | 3.2.0 | Apache-2.0 |
| spdx-exceptions | 2.5.0 | CC-BY-3.0 |
| spdx-expression-parse | 3.0.1 | MIT |
| spdx-license-ids | 3.0.23 | CC0-1.0 |
| split2 | 4.2.0 | ISC |
| ssf | 0.11.2 | Apache-2.0 |
| stackframe | 1.3.4 | MIT |
| standard-as-callback | 2.1.0 | MIT |
| state-local | 1.0.7 | MIT |
| statuses | 2.0.1, 2.0.2 | MIT |
| std-env | 3.10.0 | MIT |
| stream-shift | 1.0.3 | MIT |
| streamx | 2.23.0 | MIT |
| string_decoder | 1.1.1, 1.3.0 | MIT |
| string-argv | 0.3.1 | MIT |
| string-width | 4.2.3, 5.1.2 | MIT |
| strip-ansi | 6.0.1, 7.1.2 | MIT |
| strip-final-newline | 4.0.0 | MIT |
| stripe | 16.12.0 | MIT |
| sucrase | 3.35.1 | MIT |
| supports-color | 7.2.0, 8.1.1 | MIT |
| supports-preserve-symlinks-flag | 1.0.0 | MIT |
| swr | 2.3.4, 2.4.0 | MIT |
| tagged-tag | 1.0.0 | MIT |
| tailwind-merge | 3.4.0 | MIT |
| tailwindcss | 3.4.19 | MIT |
| tailwindcss-animate | 1.0.7 | MIT |
| tar-stream | 3.1.7 | MIT |
| text-decoder | 1.2.3 | Apache-2.0 |
| thenify | 3.3.1 | MIT |
| thenify-all | 1.6.0 | MIT |
| thread-stream | 3.1.0 | MIT |
| tiny-case | 1.0.3 | MIT |
| tinyexec | 1.0.2 | MIT |
| tinyglobby | 0.2.15 | MIT |
| to-regex-range | 5.0.1 | MIT |
| toad-cache | 3.7.0 | MIT |
| toidentifier | 1.0.1 | MIT |
| toposort | 2.0.2 | MIT |
| tr46 | 0.0.3 | MIT |
| ts-dedent | 2.2.0 | MIT |
| ts-interface-checker | 0.1.13 | Apache-2.0 |
| tslib | 2.4.1, 2.8.1 | 0BSD |
| tsscmp | 1.0.6 | MIT |
| tsx | 4.21.0 | MIT |
| type-fest | 2.19.0, 4.41.0, 5.4.4 | (MIT OR CC0-1.0) |
| type-is | 2.0.1 | MIT |
| typescript | 5.9.3 | Apache-2.0 |
| undici | 7.21.0 | MIT |
| undici-types | 5.26.5, 7.16.0 | MIT |
| unicorn-magic | 0.3.0, 0.4.0 | MIT |
| universal-github-app-jwt | 2.2.2 | MIT |
| universal-user-agent | 7.0.3 | ISC |
| universalify | 2.0.1 | MIT |
| unpipe | 1.0.0 | MIT |
| upper-case-first | 2.0.2 | MIT |
| use-sync-external-store | 1.6.0 | MIT |
| util-arity | 1.1.0 | MIT |
| util-deprecate | 1.0.2 | MIT |
| uuid | 9.0.1 | MIT |
| validate-npm-package-license | 3.0.4 | Apache-2.0 |
| vary | 1.1.2 | MIT |
| web-streams-polyfill | 4.0.0-beta.3 | MIT |
| webidl-conversions | 3.0.1 | BSD-2-Clause |
| whatwg-encoding | 3.1.1 | MIT |
| whatwg-mimetype | 4.0.0 | MIT |
| whatwg-url | 5.0.0 | MIT |
| which | 2.0.2 | ISC |
| wmf | 1.0.2 | Apache-2.0 |
| word | 0.3.0 | Apache-2.0 |
| wrap-ansi | 7.0.0 | MIT |
| wrappy | 1.0.2 | ISC |
| ws | 8.19.0 | MIT |
| xlsx | 0.18.5 | Apache-2.0 |
| xmlbuilder | 15.1.1 | MIT |
| xmlchars | 2.2.0 | MIT |
| yaml | 2.8.2 | ISC |
| yocto-queue | 0.1.0 | MIT |
| yoctocolors | 2.1.2 | MIT |
| yup | 1.7.1 | MIT |
| zip-stream | 6.0.1 | MIT |
| zod | 3.25.76 | MIT |
| zod-to-json-schema | 3.25.1 | ISC |
| zustand | 4.5.7 | MIT |
