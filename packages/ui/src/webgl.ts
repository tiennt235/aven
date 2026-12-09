let webglProbe: { reason: string | null; software: boolean; gpu?: string } | undefined;
/**
 * Why WebGL2 cannot be used here, or null when it can (allowSoftware: a CPU
 * rasterizer counts). Probed once: Chromium
 * says why in webglcontextcreationerror (for example "WebGL2 blocklisted" on
 * a machine without a usable GPU, such as a VM or a VNC display).
 */
export function webglUnavailable(allowSoftware = false): string | null {
  if (webglProbe === undefined) webglProbe = probe();
  if (webglProbe.software && allowSoftware) return null;
  return webglProbe.reason;
}

/** The GPU WebGL draws with (WEBGL_debug_renderer_info), "" when unknown. */
export function webglGpu(): string {
  if (webglProbe === undefined) webglProbe = probe();
  return webglProbe.gpu ?? "";
}

function probe(): { reason: string | null; software: boolean; gpu?: string } {
  const no = (reason: string) => ({ reason, software: false });
  if (typeof document === "undefined") return no("no document");
  const c = document.createElement("canvas");
  let why = "";
  c.addEventListener?.("webglcontextcreationerror", (e) => (why = (e as WebGLContextEvent).statusMessage));
  let ctx: WebGL2RenderingContext | null = null;
  try {
    ctx = c.getContext("webgl2") as WebGL2RenderingContext | null;
  } catch (e) {
    why = e instanceof Error ? e.message : String(e);
  }
  if (ctx) {
    const info = ctx.getExtension("WEBGL_debug_renderer_info");
    const gpu = info ? String(ctx.getParameter(info.UNMASKED_RENDERER_WEBGL) ?? "") : "";
    ctx.getExtension("WEBGL_lose_context")?.loseContext();
    // A software rasterizer draws WebGL on the CPU: slower than the DOM
    // renderer for a terminal, with the same glyphs. Orca makes the same call.
    if (softwareGpu(gpu)) return { reason: `software renderer (${gpu})`, software: true, gpu };
    return { reason: null, software: false, gpu };
  }
  return no(why || "WebGL2 is not available");
}

/** Renderer strings of CPU rasterizers (SwiftShader, Mesa llvmpipe/softpipe, Windows WARP, VM adapters). */
export function softwareGpu(renderer: string): boolean {
  return /\b(swiftshader|llvmpipe|softpipe|software rasterizer|software adapter|basic render|microsoft basic|virgl|svga3d)\b/i.test(renderer);
}
