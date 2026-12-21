// Inspeção estrutural dos artefatos Windows do agente (P-25, ADR-0006), sem depender de Windows.
//
// - .exe: lê o cabeçalho PE e responde se há assinatura Authenticode embutida (diretório de
//   segurança com WIN_CERTIFICATE do tipo PKCS#7), se há recurso de versão (RT_VERSION) e se o
//   binário foi passado por um empacotador (UPX, MPRESS, ASPack…), o que é proibido: empacotador
//   é um dos gatilhos mais comuns de falso positivo em antivírus.
// - .ps1: responde se há bloco de assinatura Authenticode.
//
// Isto NÃO valida a cadeia nem a identidade do certificado: essa é a verificação completa,
// plugada por ADVISOR_AUTHENTICODE_VERIFY_CMD no sign-release.sh e feita pelo Get-AuthenticodeSignature
// no install.ps1. Aqui só se garante que o arquivo saiu do build no formato certo.
//
// CLI: node scripts/signing/artifact-check.mjs [--require-signature] [--require-version-info] <arquivo>...
import { readFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKER_SECTIONS = [
  'UPX0',
  'UPX1',
  'UPX2',
  '.UPX',
  '.MPRESS1',
  '.MPRESS2',
  '.aspack',
  '.adata',
  '.petite',
  '.nsp0',
  '.nsp1',
];
const WIN_CERT_TYPE_PKCS_SIGNED_DATA = 0x0002;
const RT_VERSION = 16;

/** Lê o cabeçalho PE. Lança erro se o arquivo não for PE válido. */
export function inspectPe(buf) {
  const fail = (msg) => {
    throw new Error(`não é um executável PE válido: ${msg}`);
  };
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) fail('sem assinatura MZ');
  const peOff = buf.readUInt32LE(0x3c);
  if (peOff + 24 > buf.length || buf.readUInt32LE(peOff) !== 0x00004550) fail('sem cabeçalho PE');
  const coff = peOff + 4;
  const numSections = buf.readUInt16LE(coff + 2);
  const optSize = buf.readUInt16LE(coff + 16);
  const opt = coff + 20;
  if (opt + optSize > buf.length) fail('cabeçalho opcional truncado');
  const magic = buf.readUInt16LE(opt);
  let ddOff;
  if (magic === 0x20b)
    ddOff = opt + 112; // PE32+
  else if (magic === 0x10b)
    ddOff = opt + 96; // PE32
  else fail(`magic do cabeçalho opcional desconhecido (0x${magic.toString(16)})`);
  const numDirs = buf.readUInt32LE(ddOff - 4);
  const dir = (i) =>
    i < numDirs && ddOff + i * 8 + 8 <= opt + optSize
      ? { rva: buf.readUInt32LE(ddOff + i * 8), size: buf.readUInt32LE(ddOff + i * 8 + 4) }
      : { rva: 0, size: 0 };

  const sections = [];
  const secTable = opt + optSize;
  for (let i = 0; i < numSections; i++) {
    const s = secTable + i * 40;
    if (s + 40 > buf.length) fail('tabela de seções truncada');
    sections.push({
      name: buf.toString('latin1', s, s + 8).replace(/\0+$/, ''),
      vsize: buf.readUInt32LE(s + 8),
      va: buf.readUInt32LE(s + 12),
      rawSize: buf.readUInt32LE(s + 16),
      rawPtr: buf.readUInt32LE(s + 20),
    });
  }
  const rvaToOff = (rva) => {
    const s = sections.find((x) => rva >= x.va && rva < x.va + Math.max(x.vsize, x.rawSize));
    return s ? rva - s.va + s.rawPtr : -1;
  };

  // Diretório 4 (segurança): o "RVA" é offset de arquivo; aponta para WIN_CERTIFICATE.
  const sec = dir(4);
  let authenticode = false;
  if (sec.rva > 0 && sec.size >= 8 && sec.rva + 8 <= buf.length) {
    const len = buf.readUInt32LE(sec.rva);
    const type = buf.readUInt16LE(sec.rva + 6);
    authenticode =
      type === WIN_CERT_TYPE_PKCS_SIGNED_DATA && len > 8 && sec.rva + len <= buf.length;
  }

  // Diretório 2 (recursos): procura o tipo RT_VERSION na raiz.
  let versionInfo = false;
  const rsrc = dir(2);
  if (rsrc.rva > 0 && rsrc.size >= 16) {
    const root = rvaToOff(rsrc.rva);
    if (root >= 0 && root + 16 <= buf.length) {
      const n = buf.readUInt16LE(root + 12) + buf.readUInt16LE(root + 14);
      for (let i = 0; i < n && root + 16 + i * 8 + 8 <= buf.length; i++) {
        const nameField = buf.readUInt32LE(root + 16 + i * 8);
        if ((nameField & 0x80000000) === 0 && nameField === RT_VERSION) versionInfo = true;
      }
    }
  }

  const packers = sections.map((s) => s.name).filter((n) => PACKER_SECTIONS.includes(n));
  return {
    pe32plus: magic === 0x20b,
    sections: sections.map((s) => s.name),
    authenticode,
    versionInfo,
    packers,
  };
}

/** Bloco de assinatura Authenticode de script PowerShell. */
export function ps1HasSignature(text) {
  return (
    /^# SIG # Begin signature block\r?$/m.test(text) &&
    /^# SIG # End signature block\r?$/m.test(text)
  );
}

/**
 * Confere um artefato. Devolve { errors, warnings }.
 * @param {{ requireSignature?: boolean, requireVersionInfo?: boolean }} opts
 */
export function checkArtifact(path, buf, opts = {}) {
  const errors = [];
  const warnings = [];
  const name = basename(path);
  const ext = extname(path).toLowerCase();
  if (ext === '.exe' || ext === '.dll') {
    let info;
    try {
      info = inspectPe(buf);
    } catch (e) {
      return { errors: [`${name}: ${e.message}`], warnings };
    }
    if (info.packers.length > 0) {
      errors.push(
        `${name}: empacotado (${info.packers.join(', ')}); empacotadores são proibidos (falso positivo em antivírus)`,
      );
    }
    if (opts.requireSignature && !info.authenticode)
      errors.push(`${name}: sem assinatura Authenticode`);
    if (!info.versionInfo) {
      (opts.requireVersionInfo ? errors : warnings).push(
        `${name}: sem recurso de versão (VERSIONINFO)`,
      );
    }
  } else if (ext === '.ps1') {
    if (opts.requireSignature && !ps1HasSignature(buf.toString('utf8'))) {
      errors.push(`${name}: script PowerShell sem bloco de assinatura Authenticode`);
    }
  }
  return { errors, warnings };
}

function main(argv) {
  const opts = { requireSignature: false, requireVersionInfo: false };
  const files = [];
  for (const a of argv) {
    if (a === '--require-signature') opts.requireSignature = true;
    else if (a === '--require-version-info') opts.requireVersionInfo = true;
    else files.push(a);
  }
  if (files.length === 0) {
    process.stderr.write(
      'uso: artifact-check.mjs [--require-signature] [--require-version-info] <arquivo>...\n',
    );
    return 2;
  }
  let failed = false;
  for (const f of files) {
    const { errors, warnings } = checkArtifact(f, readFileSync(f), opts);
    for (const w of warnings) process.stderr.write(`AVISO: ${w}\n`);
    for (const e of errors) process.stderr.write(`ERRO: ${e}\n`);
    if (errors.length > 0) failed = true;
    else process.stdout.write(`ok: ${basename(f)}\n`);
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  process.exit(main(process.argv.slice(2)));
}
