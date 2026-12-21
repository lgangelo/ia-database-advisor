// SÓ PARA TESTES: simula um assinador Authenticode para exercitar o sign-release.sh sem
// certificado. Grava no .exe um WIN_CERTIFICATE do tipo PKCS#7 com conteúdo FALSO (não é uma
// assinatura de verdade e não passa em nenhuma verificação de cadeia) e acrescenta ao .ps1 um
// bloco "# SIG #" igualmente falso. Nunca use fora de scripts/signing/*.test.mjs.
import { readFileSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';

const file = process.argv[2];
const buf = readFileSync(file);
if (extname(file).toLowerCase() === '.ps1') {
  writeFileSync(
    file,
    Buffer.concat([
      buf,
      Buffer.from(
        '\r\n# SIG # Begin signature block\r\n# FALSO-SO-PARA-TESTE\r\n# SIG # End signature block\r\n',
      ),
    ]),
  );
} else {
  const peOff = buf.readUInt32LE(0x3c);
  const opt = peOff + 24;
  const ddOff = buf.readUInt16LE(opt) === 0x20b ? opt + 112 : opt + 96;
  const cert = Buffer.alloc(16);
  cert.writeUInt32LE(16, 0); // dwLength
  cert.writeUInt16LE(0x0200, 4); // WIN_CERT_REVISION_2_0
  cert.writeUInt16LE(0x0002, 6); // WIN_CERT_TYPE_PKCS_SIGNED_DATA
  cert.write('FALSO!!!', 8, 'latin1');
  const out = Buffer.concat([buf, cert]);
  out.writeUInt32LE(buf.length, ddOff + 4 * 8);
  out.writeUInt32LE(cert.length, ddOff + 4 * 8 + 4);
  writeFileSync(file, out);
}
