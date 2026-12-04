import { NextResponse } from 'next/server';
import * as h3 from 'h3-js';
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';
import {
  readLocalStore,
  writeLocalStore,
  fetchBudapestWeather,
  PredictionRunRecord,
} from '@/lib/h3-store';
import {
  H3CellRecord,
  computeNeighborSpeedRatios,
  computeNormalizedAccidentDensities,
  determineTopRiskFactor,
} from '@/lib/feature-engineering';
import { runRiskInferenceBatch } from '@/lib/onnx-inference';
import { getSupabaseClient, isSupabaseConfigured } from '@/lib/supabase';
import { fetchTomTomBudapestIncidents } from '@/lib/live-incidents';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface BkkCellTelemetry {
  speedsKmh: number[];
  vehicleCount: number;
}

/**
 * Fetches and decodes live BKK FUTÁR GTFS-RT `VehiclePositions.pb` protobuf feed
 * when `BKK_API_KEY` is configured, mapping vehicle coordinates to Uber H3 Resolution-8 cells.
 */
async function fetchLiveBkkGtfsRtTelemetry(): Promise<{
  cellTelemetry: Map<string, BkkCellTelemetry>;
  liveFeedUsed: boolean;
}> {
  const bkkApiKey = process.env.BKK_API_KEY;
  const cellTelemetry = new Map<string, BkkCellTelemetry>();

  if (!bkkApiKey) {
    return { cellTelemetry, liveFeedUsed: false };
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const url = `https://go.bkk.hu/api/query/v1/ws/gtfs-rt/full/VehiclePositions.pb?key=${encodeURIComponent(
      bkkApiKey
    )}`;

    const res = await fetch(url, {
      signal: controller.signal,
      cache: 'no-store',
    });
    clearTimeout(timeout);

    if (!res.ok) {
      return { cellTelemetry, liveFeedUsed: false };
    }

    const arrayBuffer = await res.arrayBuffer();
    const feed = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(
      new Uint8Array(arrayBuffer)
    );

    for (const entity of feed.entity) {
      const pos = entity.vehicle?.position;
      if (!pos || typeof pos.latitude !== 'number' || typeof pos.longitude !== 'number') {
        continue;
      }

      // Skip parked / terminal / boarding vehicles (STOPPED_AT === 1 or speed === 0)
      // In BKK GTFS-RT, stopped buses/trams at stops report speed = 0 m/s, which is NOT a traffic jam!
      const currentStatus = entity.vehicle?.currentStatus;
      if (currentStatus === 1) {
        continue;
      }

      const h3Index = h3.latLngToCell(pos.latitude, pos.longitude, 8);
      // GTFS-RT position.speed is in m/s; convert to km/h.
      // Only include moving vehicles (speed >= 1.2 m/s ≈ 4.3 km/h); if speed is omitted, use normal urban transit speed (10.5 m/s ≈ 38 km/h)
      const hasValidSpeed = typeof pos.speed === 'number' && pos.speed >= 1.2;
      if (typeof pos.speed === 'number' && pos.speed < 1.2) {
        // Vehicle is waiting at a stop or traffic light; count vehicle presence but do not distort road flow speed
        const existing = cellTelemetry.get(h3Index);
        if (existing) {
          existing.vehicleCount += 1;
        } else {
          cellTelemetry.set(h3Index, { speedsKmh: [], vehicleCount: 1 });
        }
        continue;
      }

      const rawSpeedMs = hasValidSpeed ? (pos.speed as number) : 10.5;
      const speedKmh = Math.min(90.0, Math.max(12.0, rawSpeedMs * 3.6));

      const existing = cellTelemetry.get(h3Index);
      if (existing) {
        existing.speedsKmh.push(speedKmh);
        existing.vehicleCount += 1;
      } else {
        cellTelemetry.set(h3Index, {
          speedsKmh: [speedKmh],
          vehicleCount: 1,
        });
      }
    }

    return {
      cellTelemetry,
      liveFeedUsed: cellTelemetry.size > 0,
    };
  } catch {
    return { cellTelemetry, liveFeedUsed: false };
  }
}

function computeMeanAndStd(
  values: number[],
  fallbackMean: number,
  fallbackStd: number
): {
  mean: number;
  std: number;
} {
  if (values.length === 0) {
    return { mean: fallbackMean, std: fallbackStd };
  }
  const rawMean = values.reduce((a, b) => a + b, 0) / values.length;
  // Blend live transit speed with road free-flow fallback so bus stop slowdowns don't fake a highway crash
  const mean = rawMean * 0.65 + fallbackMean * 0.35;
  if (values.length === 1) {
    return { mean: Number(mean.toFixed(1)), std: fallbackStd };
  }
  const variance =
    values.reduce((acc, v) => acc + (v - rawMean) * (v - rawMean), 0) /
    values.length;
  // Cap transit speed std at 12.5 km/h so normal bus vs tram speed differences don't trigger false Shockwaves
  return {
    mean: Number(mean.toFixed(1)),
    std: Number(Math.min(12.5, Math.max(2.0, Math.sqrt(variance) * 0.6)).toFixed(1)),
  };
}

let lastCronExecutionTime = 0;

async function executePredictionCycle(forceRun = false) {
  const startTime = Date.now();
  const local = readLocalStore();

  // Rate-limit external API & ONNX inference calls to at most once every 60 seconds unless forced by Admin/Cron
  if (!forceRun && startTime - lastCronExecutionTime < 60 * 1000 && local.prediction_runs.length > 0) {
    return {
      ok: true,
      cached: true,
      run: local.prediction_runs[0],
      weather: local.weather,
      bkk_gtfs_rt_live: local.prediction_runs[0].model_source.includes('BKK-GTFS-RT'),
      storage_mode: 'rate-limited-cache',
      cells_updated: local.cells.length,
      top_risk_cell: local.cells[0] || null,
    };
  }
  lastCronExecutionTime = startTime;

  const weather = await fetchBudapestWeather();
  const supabase = getSupabaseClient();
  const now = new Date();

  // Pull current grid from Supabase if configured, else use local store
  let cells: H3CellRecord[] = local.cells;
  if (supabase && isSupabaseConfigured()) {
    try {
      const { data } = await supabase.from('h3_grid').select('*');
      if (data && data.length > 0) {
        cells = data as H3CellRecord[];
      }
    } catch {
      cells = local.cells;
    }
  }

  // 1. Decode BKK GTFS-RT VehiclePositions.pb or fall back to realistic spatio-temporal telemetry
  const { cellTelemetry, liveFeedUsed } = await fetchLiveBkkGtfsRtTelemetry();

  // 1B. If TOMTOM_API_KEY is configured, pull live TomTom Traffic Incidents v5 with external_id deduplication
  // so ongoing incidents are counted once rather than accumulating unboundedly on every cron cycle.
  let tomtomIncidentsCount = 0;
  if (process.env.TOMTOM_API_KEY) {
    try {
      const ttReport = await fetchTomTomBudapestIncidents();
      if (ttReport.rows.length > 0) {
        const seenIds = new Set(
          local.raw_accidents.map((r) => r.external_id).filter((id): id is string => Boolean(id))
        );
        const cellByIdx = new Map(cells.map((c) => [c.h3_index, c]));
        let newlyIngested = 0;

        for (const r of ttReport.rows) {
          if (r.external_id && seenIds.has(r.external_id)) {
            continue;
          }
          const idx = h3.latLngToCell(r.lat, r.lng, 8);
          const targetCell = cellByIdx.get(idx);
          if (targetCell) {
            targetCell.total_accidents += 1;
            if (r.is_wet_road) targetCell.wet_accidents += 1;
            newlyIngested += 1;
            if (r.external_id) {
              seenIds.add(r.external_id);
              local.raw_accidents.unshift({
                external_id: r.external_id,
                occurred_at: r.occurred_at || now.toISOString(),
                lat: r.lat,
                lng: r.lng,
                h3_index: idx,
                is_wet_road: r.is_wet_road ? 1 : 0,
                severity: r.severity || 'light',
                osm_tram_tracks: targetCell.osm_tram_tracks,
                osm_intersection_count: targetCell.osm_intersection_count,
                created_at: now.toISOString(),
              });
            }
          }
        }

        tomtomIncidentsCount = ttReport.rows.length;
        if (newlyIngested > 0) {
          local.raw_accidents = local.raw_accidents.slice(0, 2000);
          const densityMap = computeNormalizedAccidentDensities(cells);
          for (const c of cells) {
            c.hist_accident_density = densityMap.get(c.h3_index) ?? 0;
            c.hist_wet_accident_ratio = Number(
              (c.wet_accidents / Math.max(1, c.total_accidents)).toFixed(4)
            );
          }
        }
      }
    } catch {
      // Ignore TomTom transient error during cron
    }
  }

  const hour = now.getHours();
  const isRushHour = (hour >= 7 && hour <= 9) || (hour >= 16 && hour <= 18);
  const rainSlowdown = weather.precip_mm > 0.5 ? 0.85 : 1.0;

  for (const cell of cells) {
    const liveCell = cellTelemetry.get(cell.h3_index);
    if (liveCell && liveCell.vehicleCount > 0) {
      const { mean, std } = computeMeanAndStd(
        liveCell.speedsKmh,
        cell.bkk_avg_speed,
        cell.bkk_speed_std
      );
      cell.bkk_avg_speed = mean;
      cell.bkk_speed_std = std;
      cell.bkk_vehicle_count = liveCell.vehicleCount;
    } else {
      const jitter = (Math.sin(startTime / 60000 + cell.center_lat * 1000 + cell.center_lng * 700) + 1) * 0.5;
      const hubLoadPenalty = Math.min(0.18, (cell.hist_accident_density || 0) * 0.16);
      const congestionFactor = (isRushHour ? 0.72 : 0.90) - hubLoadPenalty;
      const targetSpeed =
        cell.free_flow_kmh * congestionFactor * rainSlowdown * (0.88 + jitter * 0.20);

      cell.bkk_avg_speed = Number(
        Math.max(8.0, Math.min(cell.free_flow_kmh * 1.1, targetSpeed)).toFixed(1)
      );
      cell.bkk_speed_std = Number(
        Math.max(
          2.0,
          Math.min(
            18.0,
            (isRushHour ? 7.0 : 3.8) +
              (cell.hist_accident_density || 0) * 3.5 +
              (weather.precip_mm > 0 ? 2.5 : 0) +
              (jitter * 4.0 - 1.5)
          )
        ).toFixed(1)
      );
      cell.bkk_vehicle_count = Math.max(
        1,
        Math.round(
          (cell.osm_tram_tracks ? 8 : 4) *
            (isRushHour ? 1.5 : 1.0) *
            (0.75 + jitter * 0.5)
        )
      );
    }
  }

  // 2. Recompute spatial lag k=1 ring neighbor speed ratios via h3.gridDisk(h, 1)
  const neighborRatios = computeNeighborSpeedRatios(cells);
  for (const cell of cells) {
    cell.neighbor_speed_ratio = neighborRatios.get(cell.h3_index) ?? 0.85;
  }

  // 3. Run real ONNX Runtime inference on the [N, 14] Float32Array feature matrix
  const { probabilities, modelSource } = await runRiskInferenceBatch(
    cells,
    weather,
    now
  );

  for (let i = 0; i < cells.length; i++) {
    cells[i].risk_score = probabilities[i];
    cells[i].top_risk_factor = determineTopRiskFactor(cells[i], weather);
    cells[i].updated_at = now.toISOString();
  }

  cells.sort((a, b) => b.risk_score - a.risk_score);

  const totalVehicles = cells.reduce((acc, c) => acc + c.bkk_vehicle_count, 0);
  const executionMs = Math.max(8, Date.now() - startTime);

  const runRecord: PredictionRunRecord = {
    id: Date.now(),
    ran_at: now.toISOString(),
    cells_updated: cells.length,
    temp_c: weather.temp_c,
    precip_mm: weather.precip_mm,
    wind_kmh: weather.wind_speed_kmh,
    active_bkk_vehicles: totalVehicles,
    execution_ms: executionMs,
    model_source: [
      modelSource,
      liveFeedUsed ? 'BKK-GTFS-RT' : null,
      tomtomIncidentsCount > 0 ? `TomTom(${tomtomIncidentsCount})` : null,
    ]
      .filter(Boolean)
      .join(' + '),
  };

  local.cells = cells;
  local.weather = weather;
  local.prediction_runs = [runRecord, ...local.prediction_runs].slice(0, 25);
  writeLocalStore(local);

  // 4. Upsert to Supabase (`h3_grid` and `prediction_runs`) when configured
  let storageMode: 'supabase' | 'local-fallback' = 'local-fallback';
  if (supabase && isSupabaseConfigured()) {
    try {
      await supabase.from('h3_grid').upsert(cells, { onConflict: 'h3_index' });
      await supabase.from('prediction_runs').insert({
        cells_updated: runRecord.cells_updated,
        temp_c: runRecord.temp_c,
        precip_mm: runRecord.precip_mm,
        wind_kmh: runRecord.wind_kmh,
        active_bkk_vehicles: runRecord.active_bkk_vehicles,
        execution_ms: runRecord.execution_ms,
        model_source: runRecord.model_source,
      });
      storageMode = 'supabase';
    } catch {
      storageMode = 'local-fallback';
    }
  }

  return {
    ok: true,
    run: runRecord,
    weather,
    bkk_gtfs_rt_live: liveFeedUsed,
    storage_mode: storageMode,
    cells_updated: cells.length,
    top_risk_cell: cells[0] || null,
  };
}

export async function GET() {
  try {
    const res = await executePredictionCycle();
    return NextResponse.json(res);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

export async function POST() {
  try {
    const res = await executePredictionCycle(true);
    return NextResponse.json(res);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
