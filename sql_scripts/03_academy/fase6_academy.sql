-- Fase 6 (auditoria 17/12/2026) — Academy: matrícula ativa, progresso
-- real, deletes transacionais e certificado só com matrícula ativa.
-- Idempotente. O código tolera a ausência destas colunas/RPCs, mas as
-- proteções completas só valem depois de rodar este SQL.

-- 1) Matrícula com status e expiração (existentes nascem ativas, sem prazo)
ALTER TABLE course_enrollments ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE course_enrollments ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_course_enrollments_user_status
  ON course_enrollments (user_id, status);

-- 2) Tempo assistido registrado pelo servidor (progresso não forjável)
ALTER TABLE lesson_progress ADD COLUMN IF NOT EXISTS watched_seconds INTEGER NOT NULL DEFAULT 0;

-- 3) Delete transacional de módulo (aulas + progresso + módulo, tudo ou nada)
CREATE OR REPLACE FUNCTION delete_module_cascade(p_module_id UUID)
RETURNS void AS $$
BEGIN
  DELETE FROM lesson_progress WHERE lesson_id IN (SELECT id FROM lessons WHERE module_id = p_module_id);
  DELETE FROM lessons WHERE module_id = p_module_id;
  DELETE FROM modules WHERE id = p_module_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION delete_module_cascade(UUID) FROM PUBLIC, anon, authenticated;

-- 4) Delete transacional de curso (sem órfãos, sem apagar pela metade)
CREATE OR REPLACE FUNCTION delete_course_cascade(p_course_id UUID)
RETURNS void AS $$
BEGIN
  DELETE FROM lesson_progress WHERE lesson_id IN (
    SELECT l.id FROM lessons l JOIN modules m ON m.id = l.module_id WHERE m.course_id = p_course_id);
  DELETE FROM lessons WHERE module_id IN (SELECT id FROM modules WHERE course_id = p_course_id);
  DELETE FROM modules WHERE course_id = p_course_id;
  DELETE FROM course_enrollments WHERE course_id = p_course_id;
  DELETE FROM courses WHERE id = p_course_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION delete_course_cascade(UUID) FROM PUBLIC, anon, authenticated;

-- 5) Certificado: além de 100% das aulas, exige matrícula ATIVA.
--    (Mesma assinatura/retorno da função original.)
CREATE OR REPLACE FUNCTION check_and_issue_certificate(p_user_id UUID, p_course_id UUID)
RETURNS TABLE (
  certificate_issued BOOLEAN,
  certificate_id UUID,
  certificate_number TEXT,
  pdf_url TEXT,
  verification_hash TEXT
) AS $$
DECLARE
  v_total_lessons INT;
  v_completed_lessons INT;
  v_existing_cert RECORD;
  v_cert_number TEXT;
  v_verification_hash TEXT;
  v_cert_id UUID;
  v_matricula_ativa BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM course_enrollments
    WHERE user_id = p_user_id AND course_id = p_course_id
      AND lower(coalesce(status, 'active')) NOT IN ('cancelled','canceled','revoked','expired','suspended','refunded','inactive')
      AND (expires_at IS NULL OR expires_at > now())
  ) INTO v_matricula_ativa;
  IF NOT v_matricula_ativa THEN
    RETURN QUERY SELECT false, NULL, NULL, NULL, NULL;
    RETURN;
  END IF;

  SELECT * INTO v_existing_cert
  FROM course_certificates
  WHERE user_id = p_user_id AND course_id = p_course_id AND status = 'issued';
  IF v_existing_cert IS NOT NULL THEN
    RETURN QUERY SELECT true, v_existing_cert.id, v_existing_cert.certificate_number, v_existing_cert.pdf_url, v_existing_cert.verification_hash;
    RETURN;
  END IF;

  SELECT COUNT(l.*) INTO v_total_lessons
  FROM lessons l JOIN modules m ON m.id = l.module_id
  WHERE m.course_id = p_course_id;
  IF v_total_lessons = 0 THEN
    RETURN QUERY SELECT false, NULL, NULL, NULL, NULL;
    RETURN;
  END IF;

  SELECT COUNT(*) INTO v_completed_lessons
  FROM lesson_progress lp
  JOIN lessons l ON l.id = lp.lesson_id
  JOIN modules m ON m.id = l.module_id
  WHERE lp.user_id = p_user_id AND m.course_id = p_course_id AND lp.completed = true;

  IF v_completed_lessons < v_total_lessons THEN
    RETURN QUERY SELECT false, NULL, NULL, NULL, NULL;
    RETURN;
  END IF;

  v_cert_number := generate_certificate_number();
  v_verification_hash := generate_verification_hash(p_user_id, p_course_id);
  INSERT INTO course_certificates (user_id, course_id, certificate_number, verification_hash)
  VALUES (p_user_id, p_course_id, v_cert_number, v_verification_hash)
  RETURNING id INTO v_cert_id;

  RETURN QUERY SELECT true, v_cert_id, v_cert_number, NULL, v_verification_hash;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
