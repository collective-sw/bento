// One beat over x in 0..1, up positive.
fn bump(x: f32, at: f32, w: f32) -> f32 {
    let d = (x - at) / w;
    return exp(-d * d);
}
fn beat(x: f32) -> f32 {
    let p = fract(x);
    return 0.13 * bump(p, 0.22, 0.05) - 0.16 * bump(p, 0.385, 0.018) + 1.0 * bump(p, 0.43, 0.022) - 0.34 * bump(p, 0.48, 0.02) + 0.2 * bump(p, 0.70, 0.065);
}
fn height(px: f32, size: vec2<f32>, mode: f32) -> f32 {
    let mid = size.y * 0.66;
    if mode != 1.0 { return mid; }
    return mid - beat(px / size.x * 2.0) * size.y * 0.54;
}
fn segment(p: vec2<f32>, a: vec2<f32>, b: vec2<f32>) -> f32 {
    let ab = b - a;
    let h = clamp(dot(p - a, ab) / dot(ab, ab), 0.0, 1.0);
    return length(p - a - ab * h);
}
@fragment
fn fs_main(in: RuneShaderIn) -> @location(0) vec4<f32> {
    let size = u_rune.size;
    let p = in.uv * size;
    let mode = rune_param(4u);
    let moving = rune_param(5u) > 0.5;
    var d = 1000.0;
    for (var i = -10; i < 10; i = i + 1) {
        let x0 = p.x + f32(i) * 0.5;
        let x1 = x0 + 0.5;
        d = min(d, segment(p, vec2<f32>(x0, height(x0, size, mode)), vec2<f32>(x1, height(x1, size, mode))));
    }
    // The pen runs left to right and the trace fades behind it.
    let pen = fract(u_rune.time / 2.6) * 1.12;
    var behind = pen - in.uv.x;
    if behind < 0.0 { behind = behind + 1.12; }
    var ink = 0.75;
    var glow = 0.0;
    if moving {
        ink = mix(1.0, 0.2, smoothstep(0.0, 1.0, behind)) * (1.0 - smoothstep(1.04, 1.12, behind));
        glow = exp(-behind * 14.0);
    }
    if mode == 2.0 && moving {
        ink = 0.22 + 0.78 * exp(-behind * 9.0);
    }
    let ends = smoothstep(0.0, 0.06, in.uv.x) * (1.0 - smoothstep(0.94, 1.0, in.uv.x));
    let line = 1.0 - smoothstep(0.45, 1.25, d);
    let bloom = exp(-d * 0.55) * 0.35 * (0.25 + glow);
    let tip = vec2<f32>(pen * size.x, height(pen * size.x, size, mode));
    let dot_ = select(0.0, 1.0 - smoothstep(1.3, 2.3, length(p - tip)), moving);
    let a = clamp(max((line + bloom) * ink * ends, dot_ * ends), 0.0, 1.0);
    return rune_from_srgb(vec4<f32>(rune_param(0u), rune_param(1u), rune_param(2u), a));
}
