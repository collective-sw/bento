//! A server's heartbeat: the trace beside its name, beating while the server answers its health
//! check, flat when it does not, and searching while the app connects.

use std::sync::LazyLock;

use rune::color::Color;
use rune::{El, ElementShader, ShaderSpec, ShaderUniforms, el};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Beat {
    Flat,
    Beating,
    Searching,
}

static TRACE: LazyLock<ShaderSpec> = LazyLock::new(|| ShaderSpec::new(include_str!("heartbeat.wgsl")));

pub fn trace(beat: Beat, color: Color, says: &str, still: bool) -> El {
    let hex = crate::theme::to_hex(color);
    let part = |shift: u32| (hex >> shift & 0xff) as f32 / 255.0;
    let moving = !still && beat != Beat::Flat;
    let u = ShaderUniforms::new().vec4([part(16), part(8), part(0), 1.0]).vec4([f32::from(beat as u8), f32::from(u8::from(moving)), 0.0, 0.0]);
    el().size(96.0, 28.0).shader(ElementShader::new(&*TRACE).uniforms(u).clock(moving)).role("img").label(format!("Heartbeat: {says}"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_trace_compiles() {
        let whole = [rune::ELEMENT_SHADER_PRELUDE_WGSL, include_str!("heartbeat.wgsl")].concat();
        if let Err(e) = rune_wgsl::parse_and_validate(&whole) {
            panic!("{}", e.message);
        }
    }
}
