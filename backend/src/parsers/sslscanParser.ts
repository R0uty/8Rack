import type { FindingSeverity, ParsedFinding } from "../types/finding.js";

const PROTOCOL_LINE = /^(SSLv2|SSLv3|TLSv1\.0|TLSv1\.1)\s+enabled\b/;
const CIPHER_LINE = /^(Preferred|Accepted)\s+(\S+)\s+(\d+)\s+bits\s+(\S+)/;
const HEARTBLEED_LINE = /^(TLSv[\d.]+) vulnerable to heartbleed/;
const NOT_AFTER_LINE = /^Not valid after:\s+(.+)$/;

const OLD_PROTOCOLS: Record<string, FindingSeverity> = { SSLv2: "high", SSLv3: "medium", "TLSv1.0": "low", "TLSv1.1": "low" };

function weakCipher(name: string, bits: number): FindingSeverity | undefined {
  if (bits < 112 || /NULL|EXP|anon|^A(EC)?DH-/i.test(name)) return "medium";
  if (bits < 128 || /RC4|DES|MD5/i.test(name)) return "low";
  return undefined;
}

/** sslscan `--no-colour` output: old protocols enabled, weak ciphers accepted, heartbleed, insecure
 * renegotiation, compression, and an expired certificate each become a potential vulnerability on the
 * scanned host:port. Strong settings record nothing. `now` is when the run is parsed, for the expiry
 * check. */
export function parse(stdout: string, target: string, now: number = Date.now()): ParsedFinding[] {
  const findings: ParsedFinding[] = [];
  const add = (severity: FindingSeverity, title: string, value: string, line: string, description = title) =>
    findings.push({
      type: "potential_vulnerability",
      severity,
      title,
      description: `sslscan on ${target}: ${description}`,
      tool: "sslscan",
      confidence: 0.85,
      target,
      value,
      evidence: line,
    });

  for (const raw of stdout.split("\n")) {
    const line = raw.trim();

    const protocol = PROTOCOL_LINE.exec(line);
    if (protocol) {
      add(OLD_PROTOCOLS[protocol[1]], `${protocol[1]} enabled`, `protocol ${protocol[1]}`, line);
      continue;
    }

    const cipher = CIPHER_LINE.exec(line);
    if (cipher) {
      const [, , proto, bits, name] = cipher;
      const severity = weakCipher(name, Number(bits));
      if (severity) add(severity, `Weak cipher ${name} (${proto}, ${bits} bits)`, `cipher ${proto} ${name}`, line);
      continue;
    }

    const heartbleed = HEARTBLEED_LINE.exec(line);
    if (heartbleed) {
      add("high", `Heartbleed (${heartbleed[1]})`, `heartbleed ${heartbleed[1]}`, line);
      continue;
    }

    if (/^Insecure session renegotiation supported/i.test(line)) {
      add("low", "Insecure TLS renegotiation", "insecure renegotiation", line);
      continue;
    }
    if (/^Compression enabled/i.test(line)) {
      add("low", "TLS compression enabled (CRIME)", "tls compression", line);
      continue;
    }

    const notAfter = NOT_AFTER_LINE.exec(line);
    if (notAfter) {
      const expires = Date.parse(notAfter[1].replace(/\s+/g, " "));
      if (Number.isFinite(expires) && expires < now) {
        add("medium", "Certificate expired", "certificate expired", line, `the certificate expired on ${notAfter[1].trim()}`);
      }
    }
  }

  return findings;
}
