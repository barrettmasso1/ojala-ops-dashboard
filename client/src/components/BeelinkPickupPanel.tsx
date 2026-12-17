import { trpc } from "@/lib/trpc";
import { LIVE_CAMERA_QUERY_OPTIONS } from "@/lib/dashboardLiveState";
import { LOCAL_CAMERA_DEVICE_ID } from "@/lib/localLedgerPresentation";
import { selectConfirmedCameraData, useConfirmedCameraQueryView } from "@/lib/cameraQueryData";
import { formatVisibleCupTimestamp, visibleCupSizeLabel } from "@/lib/visibleCupReadingsPresentation";

export function BeelinkPickupPanel({ businessDate, timeZone }: { businessDate: string; timeZone: string }) {
  const session = trpc.auth.me.useQuery(undefined, { retry: false, refetchOnWindowFocus: true });
  const storeId = session.data?.storeId;
  const scope = { storeId, businessDate, deviceId: LOCAL_CAMERA_DEVICE_ID };
  const query = trpc.dashboard.beelinkPickups.useQuery(
    { businessDate, deviceId: LOCAL_CAMERA_DEVICE_ID },
    { ...LIVE_CAMERA_QUERY_OPTIONS, enabled: storeId != null, select: selectConfirmedCameraData },
  );
  const read = useConfirmedCameraQueryView(`${storeId ?? "no-store"}:${businessDate}:${LOCAL_CAMERA_DEVICE_ID}`, query, scope);
  const data = read.data;
  const report = data?.businessDate === businessDate && data.deviceId === LOCAL_CAMERA_DEVICE_ID ? data : null;
  return (
    <section className="rounded-2xl border border-[#d8e2da] bg-white p-5" aria-label="Entregas provisionales de Beelink">
      <h3 className="font-serif text-xl text-[#24332f]">Entregas provisionales · Beelink</h3>
      <p className="mt-2 text-xs text-[#52665f]">Consulta automática cada segundo. La hora de observación depende del emisor.</p>
      <p className="mt-2 min-h-6 text-sm" role="status" aria-live="off">
        {read.error ? report ? "Consulta retrasada. Se conserva la última lectura recibida." : "Registro de entregas no verificable. No se presenta como cero." : ""}
      </p>
      {report ? <>
        <p className="mt-2 font-serif text-3xl">{report.total}</p>
        <p className="mt-1 text-sm">Última observación {formatVisibleCupTimestamp(report.observedAt, timeZone)}</p>
        {report.events.length > 0 && <table className="mt-3 w-full text-left text-sm">
          <thead><tr><th scope="col">Hora de retirada</th><th scope="col">Tamaño</th></tr></thead>
          <tbody>{[...report.events].reverse().map(event => (
            <tr key={event.id} className="border-t border-[#d8e2da]">
              <td><time dateTime={event.at}>{formatVisibleCupTimestamp(event.at, timeZone)}</time></td>
              <td>{visibleCupSizeLabel(event.size)}</td>
            </tr>
          ))}</tbody>
        </table>}
      </> : !read.error && <p className="mt-2 text-sm" role="status">
        {read.status === "initial" ? "Consultando entregas…" : "Sin observación de entregas recibida."}
      </p>}
    </section>
  );
}
