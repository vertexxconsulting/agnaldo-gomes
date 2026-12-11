'use client';

import { useState, useEffect } from 'react';
import { HelpCircle, X, Send, Bot } from 'lucide-react';
import { obterIAConfig } from '@/lib/ia-config';
import { supabase } from '@/lib/supabase';
import { getHubModules, type HubModule } from '@/lib/auth';

// Textos do assistente conforme os módulos que o papel pode ver
// (mesma fonte do /hub: getHubModules em lib/auth.ts). Papel restrito
// a um módulo não recebe conteúdo das outras áreas.
function textosDoAssistente(modulos: HubModule[]) {
  const soLoja = modulos.length === 1 && modulos[0] === 'loja';
  const soAcademy = modulos.length === 1 && modulos[0] === 'academy';

  if (soLoja) {
    return {
      saudacao: 'Olá! Sou a Assistente da Loja. Tem alguma dúvida sobre produtos, pedidos ou configurações da loja?',
      responder: (pLower: string): string => {
        if (pLower.includes('produto') || pLower.includes('estoque')) {
          return '🛍️ *Produtos:* Cadastre e edite produtos na aba "Produtos" do menu da loja. Produtos ativos aparecem na vitrine.';
        }
        if (pLower.includes('pedido') || pLower.includes('venda')) {
          return '📦 *Pedidos:* Acompanhe os pedidos na aba "Pedidos". O dashboard mostra os pedidos recentes e as vendas dos últimos 30 dias.';
        }
        if (pLower.includes('frete') || pLower.includes('entrega') || pLower.includes('envio')) {
          return '🚚 *Frete:* As opções de entrega são ajustadas em "Configurações" da loja.';
        }
        return '🤖 Entendi sua dúvida. Pergunte sobre "produtos", "pedidos" ou "frete", ou use os atalhos do dashboard da loja.';
      },
    };
  }

  if (soAcademy) {
    return {
      saudacao: 'Olá! Sou a Assistente da Academy. Tem alguma dúvida sobre cursos, alunos ou matrículas?',
      responder: (pLower: string): string => {
        if (pLower.includes('curso') || pLower.includes('aula')) {
          return '🎓 *Cursos:* Gerencie cursos e aulas no painel da Academy. Cursos publicados ficam visíveis para os alunos.';
        }
        if (pLower.includes('aluno') || pLower.includes('matrícula') || pLower.includes('matricula')) {
          return '👥 *Alunos:* Alunos ativos e matrículas aparecem nas métricas do painel da Academy.';
        }
        return '🤖 Entendi sua dúvida. Pergunte sobre "cursos" ou "alunos", ou use os atalhos do painel da Academy.';
      },
    };
  }

  // Studio (secretaria/profissional) e visão completa (admin): texto original.
  return {
    saudacao: 'Olá! Sou a Assistente do Studio. Tem alguma dúvida sobre o sistema, agendamentos ou regras?',
    responder: (pLower: string): string => {
      if (pLower.includes('agendamento') || pLower.includes('marcar') || pLower.includes('manual')) {
        return '📅 *Agendamentos:* Para manuais, acesse a aba "Agenda". Encaixes pós-horário só com aprovação do gerente.';
      }
      if (pLower.includes('relat') || pLower.includes('fatur')) {
        return '📊 O relatório diário consolida os faturamentos e atendimentos. Ele é gerado e enviado na aba "IA Assistente".';
      }
      if (pLower.includes('noiva') || pLower.includes('casamento')) {
        return '💍 *Noivas:* Sinal obrigatório de 50% via PIX para bloqueio da data.';
      }
      if (pLower.includes('curso') || pLower.includes('academy')) {
        return '🎓 *Academy:* Alunos têm suporte na plataforma Vimeo e grupo VIP.';
      }
      return '🤖 Entendi sua dúvida. Como sou um simulador no momento, consulte a aba "Ajuda / Tutorial" no menu ou pergunte sobre "agendamentos", "relatórios" e "noivas".';
    },
  };
}

export function FloatingHelp() {
  const [isOpen, setIsOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [chat, setChat] = useState<Array<{ sender: 'user' | 'ia', text: string }>>([]);
  const [isTyping, setIsTyping] = useState(false);
  // Módulos do papel; null enquanto não resolve (não renderiza para não
  // piscar o assistente do Studio para papel restrito).
  const [modulos, setModulos] = useState<HubModule[] | null>(null);

  useEffect(() => {
    supabase.auth.getUser().then(({ data }: { data: { user: { user_metadata?: Record<string, unknown> } | null } | null }) => {
      const mods = getHubModules(data?.user);
      setModulos(mods);
      setChat(prev => prev.length === 0
        ? [{ sender: 'ia', text: textosDoAssistente(mods).saudacao }]
        : prev);
    }).catch(() => {
      const mods = getHubModules(null);
      setModulos(mods);
      setChat(prev => prev.length === 0
        ? [{ sender: 'ia', text: textosDoAssistente(mods).saudacao }]
        : prev);
    });
  }, []);

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!message.trim() || !modulos) return;

    const userMsg = message;
    setMessage('');
    setChat(prev => [...prev, { sender: 'user', text: userMsg }]);
    setIsTyping(true);

    // Lógica Mockada igual do Simulador
    setTimeout(() => {
      const pLower = userMsg.toLowerCase();
      const config = obterIAConfig();

      const resposta = !config.ativa
        ? '⚠️ A IA Assistente está desativada no painel.'
        : textosDoAssistente(modulos).responder(pLower);

      setChat(prev => [...prev, { sender: 'ia', text: resposta }]);
      setIsTyping(false);
    }, 800);
  };

  if (!modulos) return null;

  return (
    <>
      {/* Botão Flutuante */}
      <button
        onClick={() => setIsOpen(true)}
        className={`fixed bottom-6 right-6 w-14 h-14 bg-gold rounded-full shadow-lg shadow-gold/20 flex items-center justify-center text-black hover:scale-105 transition-transform z-40 ${isOpen ? 'scale-0' : 'scale-100'}`}
        title="Ajuda e Suporte"
      >
        <HelpCircle size={28} />
      </button>

      {/* Janela de Chat */}
      <div
        className={`fixed bottom-6 right-6 w-[340px] max-w-[calc(100vw-48px)] h-[500px] max-h-[calc(100vh-48px)] bg-[var(--color-card)] border border-[var(--border-subtle)] rounded-2xl shadow-2xl z-50 flex flex-col overflow-hidden transition-all duration-300 origin-bottom-right ${
          isOpen ? 'scale-100 opacity-100' : 'scale-0 opacity-0 pointer-events-none'
        }`}
      >
        {/* Header */}
        <div className="bg-gold px-4 py-3 flex items-center justify-between text-black">
          <div className="flex items-center gap-2 font-bold">
            <Bot size={20} />
            Assistente IA
          </div>
          <button onClick={() => setIsOpen(false)} className="hover:bg-black/10 p-1.5 rounded-full transition-colors">
            <X size={18} />
          </button>
        </div>

        {/* Chat Box */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-[var(--background)]">
          {chat.map((msg, i) => (
            <div key={i} className={`flex ${msg.sender === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm ${
                msg.sender === 'user'
                  ? 'bg-foreground/10 text-foreground rounded-tr-sm'
                  : 'bg-[var(--color-card)] border border-[var(--border-subtle)] text-foreground/80 rounded-tl-sm'
              }`}>
                {msg.text}
              </div>
            </div>
          ))}
          {isTyping && (
            <div className="flex justify-start">
              <div className="bg-[var(--color-card)] border border-[var(--border-subtle)] rounded-2xl rounded-tl-sm px-4 py-3 flex gap-1">
                <span className="w-1.5 h-1.5 bg-gold rounded-full animate-bounce [animation-delay:-0.3s]"></span>
                <span className="w-1.5 h-1.5 bg-gold rounded-full animate-bounce [animation-delay:-0.15s]"></span>
                <span className="w-1.5 h-1.5 bg-gold rounded-full animate-bounce"></span>
              </div>
            </div>
          )}
        </div>

        {/* Input */}
        <form onSubmit={handleSend} className="p-3 bg-[var(--color-card)] border-t border-[var(--border-subtle)] flex gap-2">
          <input
            type="text"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Digite sua dúvida..."
            className="flex-1 bg-[var(--background)] border border-[var(--border-subtle)] rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-gold"
          />
          <button
            type="submit"
            disabled={!message.trim() || isTyping}
            className="w-10 h-10 rounded-xl bg-gold text-black flex items-center justify-center shrink-0 disabled:opacity-50 transition-opacity"
          >
            <Send size={16} />
          </button>
        </form>
      </div>
    </>
  );
}
