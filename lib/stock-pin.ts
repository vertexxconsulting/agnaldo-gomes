/**
 * PIN de estoque do profissional — hash e verificação SOMENTE no servidor
 * (auditoria fase 4). Nunca importar em código client: usa node:crypto.
 *
 * Armazenamento: o hash vai nos dois lugares que já existiam —
 * salon_professionals.stock_pin (TEXT) e weekly_schedule._meta.stock_pin —
 * no formato `scrypt$v1$N$r$p$saltB64url$hashB64url`. Não precisa de
 * migration de coluna nova; ver sql_scripts/02_studio/
 * supabase_migration_stock_pin_hash.sql (só remove o DEFAULT '1234').
 *
 * Migração preguiçosa: PIN antigo em texto puro que confere na validação é
 * regravado hasheado pela rota POST /api/admin/estoque/pin. PIN puro igual
 * a uma senha universal antiga (1234/admin/admin123) NÃO valida mais: é o
 * padrão que todo mundo conhece, então a gestão precisa redefinir o PIN
 * individual (PUT na mesma rota, que também recusa PIN fraco).
 */
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;
const PREFIX = 'scrypt$v1$';

/** Senhas universais antigas / fracas demais para um PIN individual. */
const PINS_FRACOS = new Set(['1234', 'admin', 'admin123', '0000', '1111', '123456', 'senha']);

export function isPinFraco(pin: string): boolean {
  const p = pin.trim().toLowerCase();
  if (PINS_FRACOS.has(p)) return true;
  if (/^(.)\1+$/.test(p)) return true; // 2222, aaaa...
  if ('0123456789'.includes(p) && p.length >= 4) return true; // sequência crescente
  if ('9876543210'.includes(p) && p.length >= 4) return true; // sequência decrescente
  return false;
}

/** Regra para DEFINIR um PIN novo (PUT gestão / cadastro). Null = ok. */
export function validarNovoPin(pin: string): string | null {
  const p = pin.trim();
  if (p.length < 4 || p.length > 32) return 'O PIN deve ter entre 4 e 32 caracteres.';
  if (isPinFraco(p)) return 'PIN fraco demais (evite 1234, sequências e repetições). Escolha um PIN individual.';
  return null;
}

export function hashStockPin(pin: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(pin.trim(), salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `${PREFIX}${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export function isHashedStockPin(valor: unknown): valor is string {
  return typeof valor === 'string' && valor.startsWith(PREFIX);
}

function iguaisEmTempoConstante(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest();
  const db = createHash('sha256').update(b).digest();
  return timingSafeEqual(da, db);
}

export interface VerificacaoPin {
  ok: boolean;
  /** PIN conferiu mas ainda está em texto puro: regravar hasheado. */
  precisaRehash: boolean;
  /** PIN armazenado é uma senha universal antiga: bloqueado até redefinir. */
  pinPadraoBloqueado: boolean;
}

export function verificarStockPin(pinInformado: string, armazenado: unknown): VerificacaoPin {
  const pin = String(pinInformado ?? '').trim();
  const nao: VerificacaoPin = { ok: false, precisaRehash: false, pinPadraoBloqueado: false };
  if (!pin || typeof armazenado !== 'string' || !armazenado.trim()) return nao;
  const stored = armazenado.trim();

  if (stored.startsWith(PREFIX)) {
    const partes = stored.split('$'); // scrypt, v1, N, r, p, salt, hash
    if (partes.length !== 7) return nao;
    const [, , nStr, rStr, pStr, saltB64, hashB64] = partes;
    const N = Number(nStr), r = Number(rStr), p = Number(pStr);
    // Parâmetros vindos do banco: limitar para um valor adulterado não virar DoS.
    if (!Number.isInteger(N) || N < 1024 || N > 65536 || (N & (N - 1)) !== 0) return nao;
    if (!Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 8) return nao;
    try {
      const esperado = Buffer.from(hashB64, 'base64url');
      if (esperado.length < 32 || esperado.length > 128) return nao;
      const calculado = scryptSync(pin, Buffer.from(saltB64, 'base64url'), esperado.length, { N, r, p });
      return { ok: timingSafeEqual(calculado, esperado), precisaRehash: false, pinPadraoBloqueado: false };
    } catch {
      return nao;
    }
  }

  // Texto puro (legado): senha universal antiga não vale mais, mesmo que
  // esteja gravada como PIN "individual" (era o DEFAULT da coluna).
  if (PINS_FRACOS.has(stored.toLowerCase())) {
    return { ok: false, precisaRehash: false, pinPadraoBloqueado: true };
  }
  const ok = iguaisEmTempoConstante(pin, stored);
  return { ok, precisaRehash: ok, pinPadraoBloqueado: false };
}
