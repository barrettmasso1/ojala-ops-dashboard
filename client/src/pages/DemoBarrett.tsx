import React from "react";
import { useAuth } from "@/_core/hooks/useAuth";
import DashboardLayout from "@/components/DashboardLayout";
import {
  BarrettDemoPhotos,
  DEMO_PHOTO_LIMIT,
} from "@/components/BarrettDemoPhotos";
import { BarrettDemoSimulator } from "@/components/BarrettDemoSimulator";
import { getLoginUrl } from "@/const";
import { demoBarrettHref, resolveDemoDate } from "@/lib/barrettDemoStorage";
import { handoffReviewHref } from "@/lib/handoffVisualOverview";
import { LIVE_CAMERA_REFRESH_MS } from "@/lib/dashboardLiveState";
import { trpc } from "@/lib/trpc";
import { demoScopeKey, type DemoScope } from "@shared/barrettDemo";
import { getBusinessDate } from "@shared/businessDate";
import { Link, useLocation, useSearch } from "wouter";

function DemoBarrettScope({
  scope,
  timeZone,
}: {
  scope: DemoScope;
  timeZone: string;
}) {
  const photos = trpc.dashboard.handoffVisualEvents.useQuery(
    {
      businessDate: scope.businessDate,
      status: "all",
      limit: DEMO_PHOTO_LIMIT,
    },
    {
      refetchOnMount: "always",
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      refetchInterval: LIVE_CAMERA_REFRESH_MS,
      refetchIntervalInBackground: false,
    }
  );
  return (
    <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      <BarrettDemoSimulator
        key={demoScopeKey(scope)}
        scope={scope}
        timeZone={timeZone}
      />
      <BarrettDemoPhotos
        events={photos.data}
        isLoading={photos.isLoading}
        hasError={Boolean(photos.error)}
        scope={scope}
        timeZone={timeZone}
        onRetry={() => {
          void photos.refetch();
        }}
      />
    </div>
  );
}

export default function DemoBarrett() {
  const search = useSearch();
  const [, setLocation] = useLocation();
  const returnPath = `/dashboard/demo-barrett${search ? `?${search}` : ""}`;
  const { user, loading, error } = useAuth({
    redirectOnUnauthenticated: true,
    redirectPath: getLoginUrl(returnPath),
  });
  // Handoff Review currently represents manager access with role "admin".
  const isManager = user?.role === "admin";
  const store = trpc.auth.store.useQuery(undefined, { enabled: isManager });
  const sessionStoreId = user?.storeId;
  const storeMatches = Boolean(
    store.data &&
      Number.isSafeInteger(sessionStoreId) &&
      sessionStoreId! > 0 &&
      store.data.id === sessionStoreId
  );
  let today: string | null = null;
  try {
    if (storeMatches && store.data?.timezone)
      today = getBusinessDate(new Date(), store.data.timezone);
  } catch {
    /* Never silently substitute another store timezone. */
  }
  const resolution = resolveDemoDate(search, today ?? "");
  const date = resolution.date;
  const scope: DemoScope | null =
    storeMatches && today && date
      ? { storeId: sessionStoreId!, businessDate: date }
      : null;

  if (loading)
    return (
      <main className="min-h-screen bg-[#f7f2ea] p-8 text-[#43554f]">
        <p role="status">Verificando sesión de gerente…</p>
      </main>
    );
  if (error || !user)
    return (
      <main className="min-h-screen bg-[#f7f2ea] p-8 text-[#43554f]">
        <p role={error ? "alert" : "status"}>
          {error
            ? "No se pudo verificar la sesión."
            : "Inicia sesión para abrir la demo de gerente."}
        </p>
      </main>
    );
  if (!isManager)
    return (
      <main className="min-h-screen bg-[#f7f2ea] p-8 text-[#43554f]">
        <p role="alert">
          Acceso de gerente requerido, igual que Handoff Review. No se
          consultaron fotos.
        </p>
        <Link
          href="/portal"
          className="mt-4 inline-block underline focus-visible:outline-2"
        >
          Volver al portal
        </Link>
      </main>
    );

  return (
    <DashboardLayout>
      <main className="mx-auto w-full max-w-[1440px] space-y-6 text-[#43554f]">
        <header className="rounded-[2rem] border border-white/70 bg-white/85 p-6 shadow-sm md:p-8">
          <p className="inline-flex rounded-full bg-[#52665f] px-4 py-2 text-sm font-bold tracking-widest text-white">
            DEMO / FICTICIO · SOLO NAVEGADOR
          </p>
          <h1 className="mt-4 font-serif text-4xl tracking-tight text-[#1f2b27]">
            Demo Barrett
          </h1>
          <p className="mt-3 max-w-3xl text-sm leading-7">
            Prueba valores ficticios sin cambiar la operación de Ojala. Las
            fotos REAL recibidas se consultan aparte y permanecen en solo
            lectura.
          </p>
          {storeMatches && (
            <p className="mt-2 text-sm">
              Tienda de la sesión: {store.data!.nombre} · {store.data!.timezone}
            </p>
          )}
          <div className="mt-5 flex flex-wrap items-end gap-4">
            <label className="block text-sm font-medium">
              Fecha de negocio
              <input
                type="date"
                value={date ?? ""}
                aria-invalid={Boolean(resolution.error)}
                aria-describedby={
                  resolution.error ? "demo-date-error" : undefined
                }
                onChange={event =>
                  setLocation(demoBarrettHref(event.target.value))
                }
                className="mt-2 block h-12 rounded-full border border-[#ddd4c7] bg-[#fcfaf6] px-4 text-[#24332f] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#52665f]"
              />
            </label>
            <Link
              href={
                date
                  ? `/dashboard?date=${encodeURIComponent(date)}`
                  : "/dashboard"
              }
              className="rounded-full border border-[#52665f] px-4 py-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              Volver al dashboard
            </Link>
            {date && (
              <Link
                href={handoffReviewHref(date)}
                className="rounded-full border border-[#52665f] px-4 py-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2"
              >
                Handoff Review · misma fecha
              </Link>
            )}
          </div>
        </header>
        {resolution.error && (
          <p
            id="demo-date-error"
            role="alert"
            className="rounded-2xl border border-[#efc6c6] bg-[#fbefef] p-5 text-[#8a4343]"
          >
            {resolution.error}
          </p>
        )}
        {store.error ? (
          <p
            role="alert"
            className="rounded-2xl bg-[#fbefef] p-5 text-[#8a4343]"
          >
            No se pudo consultar la tienda de la sesión. Demo y fotos no
            disponibles.
          </p>
        ) : !store.data ? (
          <p role="status" className="rounded-2xl bg-white/85 p-5">
            Consultando tienda y zona horaria de la sesión…
          </p>
        ) : !storeMatches || !today ? (
          <p
            role="alert"
            className="rounded-2xl bg-[#fbefef] p-5 text-[#8a4343]"
          >
            La tienda o zona horaria recibida no coincide con una sesión válida.
            No se reutilizó otro ámbito.
          </p>
        ) : (
          scope && (
            <DemoBarrettScope
              key={demoScopeKey(scope)}
              scope={scope}
              timeZone={store.data.timezone}
            />
          )
        )}
      </main>
    </DashboardLayout>
  );
}
