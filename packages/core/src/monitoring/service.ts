import type pg from 'pg';
import type { MonitoringCheck, MonitoringReport, MonitoringReportResponse, MonitoringStatusResponse } from '@veltrixeye/contracts';
import type { AdminAlertService } from '../notifications/admin-alerts.js';

/**
 * Applies a prober report (see `monitoringReportSchema`) to durable state.
 *
 * The report is produced by the stateless prober — the GitHub Actions workflow
 * `.github/monitoring.yml` running `scripts/monitoring/run-checks.mjs` — which
 * is the only component that can notice the API or the website being down
 * (an API cannot reliably page about itself). This service never performs
 * network probes; it records history, transitions alert state and queues
 * operator notifications through `AdminAlertService`.
 *
 * Authorization lives at the route: the report endpoint exists only when the
 * worker token is configured and is compared in constant time.
 */

export type MonitoringQueryable = Pick<pg.Pool, 'query'>;

export interface MonitoringServiceDeps {
  pool: MonitoringQueryable;
  alerts: Pick<AdminAlertService, 'applyCheck' | 'states'>;
}

export class MonitoringService {
  constructor(private readonly deps: MonitoringServiceDeps) {}

  async record(report: MonitoringReport): Promise<MonitoringReportResponse> {
    let recorded = 0;
    const fired: MonitoringReportResponse['fired'] = [];
    const resolved: string[] = [];
    const suppressed: string[] = [];
    for (const check of report.checks) {
      await this.deps.pool.query(
        `INSERT INTO monitoring_checks (key, status, severity, title, detail, link, latency_ms, evidence, source_run_url, checked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)`,
        [
          check.key,
          check.status,
          check.severity,
          check.title.slice(0, 160),
          check.detail.slice(0, 1000),
          check.link,
          check.latencyMs === null || check.latencyMs === undefined ? null : Math.min(2_147_483_647, Math.trunc(check.latencyMs)),
          check.evidence ? JSON.stringify(check.evidence) : null,
          report.runUrl,
          report.checkedAt,
        ],
      );
      recorded += 1;
      const result = await this.deps.alerts.applyCheck(check, { sourceUrl: report.runUrl });
      if (result.action === 'fired') fired.push({ key: check.key, severity: result.severity ?? check.severity, deliveries: result.deliveries });
      else if (result.action === 'resolved') resolved.push(check.key);
      else if (result.action === 'suppressed') suppressed.push(check.key);
    }
    return { recorded, fired, resolved, suppressed };
  }

  async status(): Promise<MonitoringStatusResponse> {
    const states = await this.deps.alerts.states();
    const { rows } = await this.deps.pool.query<{ key: string; status: string; checked_at: Date; latency_ms: number | null }>(
      `SELECT key, status, checked_at, latency_ms FROM monitoring_checks ORDER BY checked_at DESC, id DESC LIMIT 50`,
    );
    return {
      states: states.map((s) => ({
        key: s.key,
        status: s.status,
        severity: s.severity,
        since: s.since,
        lastNotifiedAt: s.last_notified_at ? new Date(s.last_notified_at).toISOString() : null,
        consecutiveFailures: s.consecutive_failures,
        lastDetail: s.detail,
      })),
      recentChecks: rows.map((r) => ({
        key: r.key,
        status: r.status as MonitoringCheck['status'],
        checkedAt: new Date(r.checked_at).toISOString(),
        latencyMs: r.latency_ms,
      })),
    };
  }
}
