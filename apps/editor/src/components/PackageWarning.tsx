import { tr, useLocale } from "../i18n";
import type { PackageWarnings } from "../lib/packageWarnings";

export function PackageWarning({ result, index }: { result: PackageWarnings; index: number }) {
  useLocale();
  const detail = result.warningDetails?.find(item =>
    item.warningIndex === index && item.code === "MISSING_INSTALLED_EFFECTS");
  const ids = detail?.effectIds;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every(id => typeof id === "string" && id.length > 0)) {
    return <>{result.warnings[index]}</>;
  }
  return <>{tr("工程引用了未安装的效果。效果引用已保留，请安装下列效果并重启 CutVoke。")}{" "}
    <bdi dir="ltr">{ids.join(", ")}</bdi></>;
}
