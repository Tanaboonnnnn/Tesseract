import { describe, expect, it, vi } from "vitest";
import { classroomResumeCandidate, readableClassroomAnswer } from "../src/pages/Classroom.tsx";

vi.mock("../src/lib/theme.ts", () => ({ useLayout: () => ["fieldbook"] }));

const lessons = [{id:"first"}, {id:"second"}];

describe("Classroom resume navigation", () => {
  it("does not replace a synced cursor with the implicit first lesson", () => {
    expect(classroomResumeCandidate(lessons, "", true)).toBeUndefined();
    expect(classroomResumeCandidate(lessons, "", false)).toEqual(lessons[0]);
  });
  it("remembers an explicit valid lesson, not an unknown or section-only fragment", () => {
    expect(classroomResumeCandidate(lessons, "#second", true)).toEqual(lessons[1]);
    expect(classroomResumeCandidate(lessons, "#first-part-2", true)).toBeUndefined();
    expect(classroomResumeCandidate(lessons, "#removed", false)).toBeUndefined();
    expect(classroomResumeCandidate([], "", false)).toBeUndefined();
  });
});

describe("Classroom unfinished versus submitted answers", () => {
  const receipt = { attempt_id:"attempt", lesson_id:"second", question_id:"q1", revision_id:"release", score:1 };
  it("renders choices and text from a restored but ungraded draft", () => {
    expect(readableClassroomAnswer("multi",undefined,[2,0])).toEqual([2,0]);
    expect(readableClassroomAnswer("explain",undefined,"A Thai learner’s unfinished explanation")).toBe("A Thai learner’s unfinished explanation");
    expect(readableClassroomAnswer("single",undefined,undefined)).toEqual([]);
    expect(readableClassroomAnswer("explain",undefined,undefined)).toBe("");
  });
  it("gives committed work precedence over stale autosave and ignores malformed choices", () => {
    expect(readableClassroomAnswer("single",{...receipt,answer:"[1]"},[0])).toEqual([1]);
    expect(readableClassroomAnswer("explain",{...receipt,answer:"Checked answer"},"Old draft")).toBe("Checked answer");
    expect(readableClassroomAnswer("multi",{...receipt,answer:"not JSON"},[0,2])).toEqual([]);
  });
});
