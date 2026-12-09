import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { api, type CourseRevision } from "../lib/api.ts";
import { fieldbookCourseLink, mostRecentFieldbookCourse } from "../lib/fieldbook-workspace.ts";

export function FieldbookCourseHero({courses}:{courses:readonly CourseRevision[]}) {
  const {data} = useQuery({queryKey:["classroom-resume"],queryFn:api.classroomResume});
  const pointer = data?.enabled ? data.resume : undefined; // legacy browser remains localStorage-backed
  const course = mostRecentFieldbookCourse(courses, pointer);
  const saved = course ? fieldbookCourseLink(course.course_id, pointer) : undefined;
  return <section className="fk-feature" aria-label="Continue learning">
    <p className="fk-label">Continue learning</p>
    <h2>{course?.title ?? "Your learning library"}</h2>
    <p className="fk-muted">{saved?.title ?? (course ? "Reviewed classroom course" : "Find a course or keep working through a roadmap.")}</p>
    <Link className="fk-primary" to={saved?.to ?? "/learning"}>{saved?.title ? "Resume chapter" : course ? "Open course" : "Browse learning"}</Link>
  </section>;
}
