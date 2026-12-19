import tseslint from "typescript-eslint";
export default tseslint.config({ignores:["dist/**","node_modules/**"]},...tseslint.configs.recommended,{files:["packages/**/*.ts","tests/**/*.ts"],rules:{"@typescript-eslint/no-explicit-any":"error"}});
