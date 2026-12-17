import { z } from "zod";

/**
 * Side-effect module for code that runs under the web app's strict CSP (ADR-029: no 'unsafe-eval').
 * zod 4 probes `new Function("")` when it builds an object schema, to decide whether to compile a faster parser; under
 * our CSP the probe is blocked (harmlessly caught) but still reported as a CSP violation on every page. `jitless`
 * skips the probe and the compiled parser. Import it FIRST in the browser entry, before any module defines schemas.
 */
z.config({ jitless: true });
