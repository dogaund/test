/**
 * ARCH6 §3: машина цели — публичная поверхность каталога core/goal.
 *  record   — хранимая запись chat.goal (единственный источник);
 *  machine  — единственный переход reduceGoal;
 *  derive   — производные значения (UI, планировщик);
 *  migrate  — v41 → v42 на границе хранения;
 *  texts    — все тексты (пробы, пинки, отповеди, причины);
 *  predicates — классификация ответов и прогресса.
 */
export * from "./record"
export * from "./machine"
export * from "./derive"
export * from "./migrate"
export * from "./texts"
export * from "./predicates"
