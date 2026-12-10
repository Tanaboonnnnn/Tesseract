import { isThaiLesson } from "../../../lib/lesson-language.ts";
import type { Status } from "./model.ts";
export const studioCopy=(language?:string)=>isThaiLesson(language)?{
 view:"มุมมองโมเดล",studio:"สตูดิโอ",original:"ต้นฉบับ",orbit:"หมุนโมเดล 3 มิติ",surfaces:"วัสดุแบบสตูดิโอ",inspect:"สำรวจชิ้นส่วน",model:"โมเดลที่ผู้เขียนกำหนด",inFocus:"กำลังเน้น",outside:"ไม่ได้เน้น",fault:"ขัดข้อง",telemetry:"ค่าประจำขั้น",fallback:"ใช้กราฟิก 3 มิติไม่ได้ ยังใช้โมเดลด้านล่างและเรียนต่อจากขั้นเดิมได้",statuses:{idle:"รอ",active:"ทำงาน",warning:"เตือน",error:"ขัดข้อง",data:"สัญญาณ"} satisfies Record<Status,string>
}:{
 view:"Model view",studio:"Studio",original:"Original",orbit:"Orbit in 3D",surfaces:"Studio surfaces",inspect:"Inspect",model:"Authored model",inFocus:"In focus",outside:"Not in focus",fault:"Fault",telemetry:"Step telemetry",fallback:"3D graphics are unavailable. The interactive model below keeps your place.",statuses:{idle:"Standby",active:"Active",warning:"Warning",error:"Fault",data:"Signal"} satisfies Record<Status,string>
};
