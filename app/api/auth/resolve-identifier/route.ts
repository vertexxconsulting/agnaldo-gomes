import { NextResponse } from 'next/server';

/**
 * DESATIVADA (auditoria fase 3): esta rota devolvia e-mail + nome completo
 * a partir de um nickname, sem autenticação — enumeração de contas.
 * O login por nickname agora é resolvido no servidor em
 * POST /api/auth/login-nickname (nickname + senha, erro genérico).
 * Mantida como 410 para não quebrar silenciosamente algum cliente antigo
 * e deixar claro no log/rede que o caminho mudou. Não processa o corpo.
 */
export async function POST() {
  return NextResponse.json(
    { error: 'Rota desativada. Use o login por nickname.' },
    { status: 410 }
  );
}
