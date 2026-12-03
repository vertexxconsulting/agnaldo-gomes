'use client';

import { SplitLogin } from '@/components/SplitLogin';
import { ROLES } from '@/lib/auth';

export default function AdminLojaLoginPage() {
  return (
    <SplitLogin
      logoSrc="/logo-agnaldo.svg"
      sideBg="dark"
      sideBgImage="/Metodo-AG.webp"
      centeredCard={true}
      title="Loja Admin AG"
      subtitle="Painel de controle do e-commerce Agnaldo Gomes."
      formTitle="Acesso Administrativo"
      formSubtitle="Gerencie produtos, pedidos e integrações."
      cta="Acessar Loja"
      redirectTo="/admin-loja"
      allowedRoles={[ROLES.LOJA_ADMIN, ROLES.STUDIO_ADMIN, ROLES.ADMIN]}
      hint="Digite o e-mail e senha cadastrados no Supabase para acessar o painel administrativo da loja."
      backHref="/loja"
      backLabel="Voltar à loja"
    />
  );
}
