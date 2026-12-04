import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getSupabaseClient, isSupabaseConfigured } from '@/lib/supabase';
import { invalidateOnnxSessionCache } from '@/lib/onnx-inference';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_ONNX_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const file = formData.get('file') as File | null;

    if (!file) {
      return NextResponse.json(
        { ok: false, error: 'Nincs .onnx modell fájl kiválasztva.' },
        { status: 400 }
      );
    }

    if (!file.name.toLowerCase().endsWith('.onnx')) {
      return NextResponse.json(
        { ok: false, error: 'Csak .onnx kiterjesztésű modell fájl tölthető fel.' },
        { status: 400 }
      );
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    if (buffer.length === 0) {
      return NextResponse.json(
        { ok: false, error: 'A feltöltött .onnx fájl üres.' },
        { status: 400 }
      );
    }

    if (buffer.length > MAX_ONNX_SIZE_BYTES) {
      return NextResponse.json(
        { ok: false, error: 'A modell fájl mérete meghaladja a 50 MB limitet.' },
        { status: 413 }
      );
    }

    let savedLocal = false;
    const modelDir = path.join(process.cwd(), 'public', 'models');
    const modelPath = path.join(modelDir, 'budapest_risk_model.onnx');

    try {
      if (!fs.existsSync(modelDir)) {
        fs.mkdirSync(modelDir, { recursive: true });
      }
      fs.writeFileSync(modelPath, buffer);
      savedLocal = true;
    } catch {
      savedLocal = false;
    }

    let savedSupabase = false;
    const supabase = getSupabaseClient();
    if (supabase && isSupabaseConfigured()) {
      try {
        const { error } = await supabase.storage
          .from('models')
          .upload('budapest_risk_model.onnx', buffer, {
            contentType: 'application/octet-stream',
            upsert: true,
          });
        if (!error) savedSupabase = true;
      } catch {
        savedSupabase = false;
      }
    }

    if (!savedLocal && !savedSupabase) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Nem sikerült menteni az ONNX modellt sem helyileg (read-only fájlrendszer), sem a Supabase Storage-ba. Konfiguráld a SUPABASE_URL és SUPABASE_SERVICE_ROLE_KEY változókat.',
        },
        { status: 500 }
      );
    }

    // Force ONNX singleton session reload on next prediction run
    invalidateOnnxSessionCache();

    return NextResponse.json({
      ok: true,
      filename: file.name,
      size_bytes: buffer.length,
      saved_local: savedLocal,
      saved_supabase: savedSupabase,
      message: `ONNX modell sikeresen feltöltve és aktiválva (${(buffer.length / 1024).toFixed(1)} KB).`,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
