import { requireSuperAdmin } from "@/lib/auth-guards";
import { PageHeader, SectionCard } from "@/components/app/PageChrome";
import { formatDateTime } from "@/lib/formatting";
import { listJobTypeSummaries } from "@/lib/platform-operations/jobs";
import { Breadcrumbs, StatusPill } from "@/components/admin/OperationsUI";
import { SchedulerPanel } from "@/components/admin/SchedulerPanel";
import { getSchedulerStatus } from "@/lib/scheduler/admin";
import { PLATFORM_TIME_ZONE } from "@/lib/calendar-dates";

export default async function PlatformJobsPage() {
  await requireSuperAdmin();

  const [jobs, scheduler] = await Promise.all([listJobTypeSummaries(), getSchedulerStatus()]);

  return (
    <main className="space-y-6">
      <Breadcrumbs items={[{ href: "/admin/platform", label: "Overview" }, { label: "Background Operations" }]} />
      <PageHeader
        title="Background Operations"
        description="Scheduled jobs: whether each is switched on, what is waiting for it, and its recorded runs. Every job is off until it has been individually qualified. Turning a job on, running it once or pausing it is recorded in the audit log."
      />

      <SectionCard title={`Scheduler — ${scheduler.jobs.length} jobs`}>
        <SchedulerPanel status={scheduler} />
      </SectionCard>

      <SectionCard title="Activity inferred from each job's own records">
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="bg-slate-50 text-left text-slate-700">
              <tr>
                <th scope="col" className="px-4 py-3">Job type</th>
                <th scope="col" className="px-4 py-3">Route</th>
                <th scope="col" className="px-4 py-3">Status</th>
                <th scope="col" className="px-4 py-3">Last success</th>
                <th scope="col" className="px-4 py-3">Failures (7 days)</th>
                <th scope="col" className="px-4 py-3">Notes</th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((job) => (
                <tr key={job.jobType} className="border-t border-slate-100">
                  <td className="px-4 py-3 font-semibold text-slate-900">{job.jobType}</td>
                  <td className="px-4 py-3"><code className="text-xs text-slate-700">{job.route}</code></td>
                  <td className="px-4 py-3"><StatusPill status={job.status} /></td>
                  <td className="px-4 py-3 text-slate-700">{job.lastSuccessAt ? formatDateTime(job.lastSuccessAt, PLATFORM_TIME_ZONE) : "Unknown"}</td>
                  <td className="px-4 py-3 text-slate-700">{job.status === "unknown" ? "—" : job.recentFailureCount7d}</td>
                  <td className="px-4 py-3 text-slate-600">{job.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SectionCard>
    </main>
  );
}
