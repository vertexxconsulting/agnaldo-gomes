'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/Button';
import { CardGlass } from '@/components/CardGlass';
import { CalendarX } from 'lucide-react';

/**
 * Página pública do link de cancelamento enviado ao cliente
 * (buildCancelamentoClienteUrl em lib/cancel-token.ts).
 * O link carrega id + token assinado/expirável; sem token válido a API
 * recusa (fail-closed) e a orientação é falar com a recepção.
 * Não exibe dado nenhum do agendamento — só confirma o cancelamento.
 */
export default function CancelarAgendamentoPage() {
  const [id, setId] = useState('');
  const [token, setToken] = useState('');
  const [motivo, setMotivo] = useState('');
  const [estado, setEstado] = useState<'form' | 'enviando' | 'ok' | 'erro'>('form');
  const [mensagem, setMensagem] = useState('');

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setId(params.get('id') ?? '');
    setToken(params.get('token') ?? '');
  }, []);

  const linkInvalido = !id || !token;

  async function confirmar() {
    setEstado('enviando');
    try {
      const res = await fetch('/api/agendamento/cancelar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, token, motivo: motivo.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMensagem(
          data.error ||
            'Não foi possível cancelar este agendamento. Fale com a recepção do Studio.'
        );
        setEstado('erro');
        return;
      }
      setEstado('ok');
    } catch {
      setMensagem('Erro de conexão. Tente de novo ou fale com a recepção do Studio.');
      setEstado('erro');
    }
  }

  return (
    <div className="flex flex-col w-full py-12 md:py-20 bg-[var(--background)] min-h-[80vh] items-center justify-center">
      <div className="container mx-auto px-4 sm:px-6 max-w-md">
        <CardGlass className="p-8">
          <h1 className="text-2xl font-bold mb-2 flex items-center gap-2">
            <CalendarX className="text-gold" /> Cancelar agendamento
          </h1>

          {estado === 'ok' ? (
            <p className="text-foreground/70">
              Agendamento cancelado. Se quiser remarcar, fale com a recepção do Studio
              pelo WhatsApp ou faça um novo agendamento pelo site.
            </p>
          ) : linkInvalido ? (
            <p className="text-foreground/70">
              Este link de cancelamento é inválido ou expirou. Para cancelar, fale com
              a recepção do Studio pelo WhatsApp.
            </p>
          ) : (
            <>
              <p className="text-foreground/70 mb-6">
                Confirme o cancelamento do seu horário. Se puder, conte o motivo —
                ajuda o Studio a se organizar.
              </p>
              <label className="block text-sm font-medium text-foreground/80 mb-2">
                Motivo (opcional)
              </label>
              <textarea
                value={motivo}
                onChange={(e) => setMotivo(e.target.value)}
                placeholder="Ex: Tive um imprevisto..."
                maxLength={500}
                className="w-full bg-[var(--background)] border border-[var(--border-subtle)] rounded-lg p-3 text-sm text-foreground focus:outline-none focus:border-gold h-24 resize-none mb-6"
              />
              {estado === 'erro' && (
                <p className="text-red-500 text-sm mb-4" role="alert">
                  {mensagem}
                </p>
              )}
              <Button
                variant="primary"
                size="lg"
                className="w-full"
                onClick={confirmar}
                disabled={estado === 'enviando'}
              >
                {estado === 'enviando' ? 'Cancelando...' : 'Confirmar cancelamento'}
              </Button>
            </>
          )}
        </CardGlass>
      </div>
    </div>
  );
}
