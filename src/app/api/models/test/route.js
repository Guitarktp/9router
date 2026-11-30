import { NextResponse } from "next/server";
import { getApiKeys } from "@/lib/localDb";
import { GLOBAL_PROVIDER_VIEW } from "@/app/(dashboard)/dashboard/providers/providerViewContext";
import { pingModelByKind } from "./ping";

// POST /api/models/test - Ping a single model via internal completions or embeddings
export async function POST(request) {
  try {
    const { model, kind, view } = await request.json();
    if (!model) return NextResponse.json({ error: "Model required" }, { status: 400 });
    const modelKind = kind || "llm";
    let dashboardRouting;
    if (view !== undefined) {
      if (typeof view !== "string" || !view.trim() || modelKind !== "llm") {
        return NextResponse.json({ ok: false, error: "Invalid model test view" }, { status: 400 });
      }
      if (view === GLOBAL_PROVIDER_VIEW) {
        dashboardRouting = { apiKey: null };
      } else {
        const key = (await getApiKeys()).find((entry) => entry.id === view && entry.isActive);
        if (!key?.key) {
          return NextResponse.json({ ok: false, error: "Selected API key is disabled or no longer exists" }, { status: 404 });
        }
        dashboardRouting = { apiKey: key.key };
      }
    }
    const result = await pingModelByKind(model, modelKind, undefined, dashboardRouting);
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ ok: false, error: err.message }, { status: 500 });
  }
}
