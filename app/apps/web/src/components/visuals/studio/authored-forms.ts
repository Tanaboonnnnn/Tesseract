import { authorForm } from "./form.ts";
import type { Part,Vec } from "./model.ts";
const box=(role:Part["role"],at:Vec,size:Vec,shape:Part["shape"]="box"):Part=>({role,at,size,shape});
const dimmOutline:NonNullable<Part["outline"]>=[[0,.04],[.02,0],[.98,0],[1,.04],[1,.35],[.978,.35],[.978,.46],[1,.46],[1,.96],[.98,1],[.45,1],[.45,.81],[.422,.81],[.422,1],[.02,1],[0,.96],[0,.46],[.022,.46],[.022,.35],[0,.35]];
// One cutaway processor package. Two pin banks and one clipped corner identify the package.
// Offset heat spreader deliberately exposes the silicon/die and cache bank, not a screen.
export const processor=authorForm("processor-package",[.50,.26,.87],[
 box("base",[.04,.04,.02],[.92,.92,.10],"chamfer"),
 {role:"substrate",shape:"profile",at:[.015,.015,.12],size:[.97,.97,.17],outline:[[.14,0],[1,0],[1,1],[0,1],[0,.14]]},
 ...Array.from({length:9},(_,i)=>box("contact",[.10+i*.083,.89,.292],[.050,.074,.045])),
 ...Array.from({length:7},(_,i)=>box("contact",[.88,.15+i*.09,.292],[.072,.048,.045])),
 box("die",[.18,.13,.31],[.56,.60,.30],"chamfer"),
 ...Array.from({length:4},(_,i)=>box("cell",[.23+i*.105,.22,.612],[.075,.19,.045])),
 box("steel",[.10,.54,.33],[.72,.29,.36],"chamfer"),box("plate",[.13,.56,.69],[.66,.23,.07],"chamfer"),
 box("contact",[.07,.07,.295],[.075,.075,.03],"chamfer"),
]);
// A flat magnified region inside the processor die. No freestanding appliance chassis or external port.
export const sram=authorForm("on-die-sram",[.48,.22,.92],[
 box("die",[.025,.07,0],[.95,.86,.24],"chamfer"),
 ...Array.from({length:4},(_,r)=>Array.from({length:6},(_,c)=>box("cell",[.065+c*.125,.13+r*.175,.25],[.096,.13,.29]))).flat(),
 ...Array.from({length:4},(_,i)=>box("steel",[.85,.14+i*.175,.24],[.08,.12,.19])),
 box("contact",[.065,.87,.25],[.86,.021,.045]),
]);
// Long keyed DIMM: the card itself has an actual concave notch (not paint), IC packages and
// separate contacts on both sides of the mechanical key. Drawn face-up as in a parts tray.
export const dimm=authorForm("memory-dimm",[.8,.18,.78],[
 {role:"substrate",shape:"profile",at:[0,0,.12],size:[1,1,.21],outline:dimmOutline},
 ...Array.from({length:24},(_,i)=>i===10?[]:[box("contact",[.038+i*.039,.82,.336],[.029,.142,.04])]).flat(),
 ...Array.from({length:6},(_,i)=>box("die",[.08+i*.145,.18,.34],[.115,.46,.52],"chamfer")),
 ...Array.from({length:5},(_,i)=>box("steel",[.15+i*.153,.69,.34],[.033,.050,.16])),
]);
const slotTab:NonNullable<Part["outline"]>=[[0,0],[.70,0],[.78,.17],[1,.17],[1,1],[0,1]];
export const pointerCard=authorForm("pointer-binding",[.41,.12,.91],[
 {role:"paper-shadow",shape:"profile",at:[.015,.05,0],size:[.97,.94,.16],outline:slotTab},
 {role:"paper",shape:"profile",at:[0,.01,.16],size:[.97,.94,.42],outline:slotTab},
 box("ink",[.06,.17,.59],[.29,.06,.08]),box("paper-shadow",[.06,.31,.59],[.81,.025,.03]),
 {role:"chalk",shape:"profile",at:[.68,.46,.59],size:[.20,.28,.12],outline:[[0,.30],[.53,.30],[.53,0],[1,.50],[.53,1],[.53,.70],[0,.70]]},
]);
// Two equal-size scalar slots are intentional: sizeof(int)=4 *in the illustrated machine*.
export const intSlot=authorForm("integer-slot",[.53,.16,.75],[
 box("wood",[.02,.03,0],[.96,.94,.20],"chamfer"),
 box("paper",[.04,.055,.20],[.92,.88,.31],"chamfer"),
 box("ink",[.07,.13,.52],[.31,.045,.045]),
 ...Array.from({length:4},(_,i)=>box("paper-shadow",[.09+i*.20,.69,.52],[.15,.14,.07])),
]);
