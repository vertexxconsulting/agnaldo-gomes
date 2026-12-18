import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { requireAcademyAuth } from '@/lib/api-auth';

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAcademyAuth();
  if (auth.error) return auth.error;
  try {
    const resolvedParams = await params;
    const { error } = await supabaseAdmin
      .from('academy_vip_schedules')
      .delete()
      .eq('id', resolvedParams.id);

    if (error) throw error;
    return NextResponse.json({ success: true });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
