import { supabase } from "@/lib/supabase";
import type { Plan } from "./auraPlan";

const missingColumn = (error: { code?: string; message?: string } | null) =>
  (error?.code === "42703" || error?.code === "PGRST204") && error.message?.includes("aura_floor_plan");

/** Keep existing deployments readable even during a rolling SQL upgrade. */
export async function readTourOwner(client: boolean, id: string | number, editor: boolean) {
  const table = client ? "virtual_tours" : "properties";
  const fields = client
    ? "id,title,status,client_token,expires_at,activated_at,paused_at,show_aura360_branding"
    : editor
      ? "id,title,virtual_tour_status,virtual_tour_published_at,show_aura360_branding"
      : "virtual_tour_status,show_aura360_branding";
  type Owner = {
    id: string;
    title: string;
    client_token?: string;
    status?: "active" | "paused" | "expired" | "draft";
    expires_at?: string | null;
    activated_at?: string | null;
    paused_at?: string | null;
    show_aura360_branding?: boolean;
    virtual_tour_status?: "published" | "draft";
    virtual_tour_published_at?: string | null;
    aura_floor_plan?: unknown;
  };
  const load = (columns: string) => supabase.from(table).select(columns).eq("id", id).single<Owner>();
  const result = await load(fields + ",aura_floor_plan");
  if (missingColumn(result.error)) return { ...(await load(fields)), legacy: true };
  return { ...result, legacy: false };
}

export async function readClientTour(token: string) {
  const result = await supabase.rpc("aura_client_tour_v2", { p_token: token });
  if (result.error?.code === "PGRST202" || result.error?.code === "42883") {
    return supabase.rpc("get_client_virtual_tour", { p_token: token });
  }
  return result;
}

// One document per tour. Update through the same RLS-protected admin path
// as the other settings and refuse to overwrite another editor's revision.
export async function saveTourPlan(client: boolean, id: string, next: Plan, previous: string) {
  const query = supabase
    .from(client ? "virtual_tours" : "properties")
    .update({ aura_floor_plan: next })
    .eq("id", id);
  const guarded = previous
    ? query.eq("aura_floor_plan->>rev", previous)
    : query.is("aura_floor_plan", null);
  const { data, error } = await guarded.select("id").maybeSingle();
  if (error)
    throw new Error(
      missingColumn(error)
        ? "Ekzekuto skriptin e Fazës 2 në Supabase dhe rifresko faqen."
        : "Ruajtja dështoi. Kontrollo lidhjen dhe të drejtat e redaktimit.",
    );
  if (!data)
    throw new Error(
      "Ky plan ka ndryshuar ose mungon leja për ruajtje. Rifresko faqen para se të vazhdosh.",
    );
}
