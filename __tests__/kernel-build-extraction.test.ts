import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';

describe('Kernel Kconfig, Makefile, and Bazel extraction', () => {
  let dir: string;
  let cg: CodeGraph;

  const write = (rel: string, body: string) => {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-kernel-build-'));

    write(
      'Kconfig.ext',
      'menu "Samsung Exynos"\n' +
        'source "drivers/soc/samsung/Kconfig"\n' +
        'config EXYNOS_S5E8535\n' +
        '    bool "Exynos S5E8535 support"\n' +
        '    depends on ARM64\n' +
        'endmenu\n'
    );
    write(
      'drivers/soc/samsung/Makefile',
      'obj-$(CONFIG_EXYNOS_S5E8535) += exynos_pmu.o\n'
    );
    write(
      'BUILD.bazel',
      'load("//build/kernel/kleaf:kernel.bzl", "kernel_build")\n\n' +
        'kernel_build(\n' +
        '    name = "s5e8535_gki",\n' +
        '    srcs = glob(["**"]),\n' +
        ')\n'
    );
    write(
      's5e8535_modules.bzl',
      'def register_s5e8535_modules():\n' +
        '    ddk_module(name = "mali_kbase")\n'
    );
    write(
      'galaxy_ogki_defconfig',
      'CONFIG_EXYNOS_S5E8535=y\n'
    );

    cg = CodeGraph.initSync(dir);
    await cg.indexAll();
  });

  afterEach(() => {
    if (cg) cg.destroy();
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('indexes Kconfig.ext, Makefile, BUILD.bazel, .bzl, and defconfig', () => {
    const files = new Set(cg.getFiles().map((f) => f.path));
    expect(files).toContain('Kconfig.ext');
    expect(files).toContain('drivers/soc/samsung/Makefile');
    expect(files).toContain('BUILD.bazel');
    expect(files).toContain('s5e8535_modules.bzl');
    expect(files).toContain('galaxy_ogki_defconfig');

    expect(cg.getNodesInFile('Kconfig.ext').map((n) => n.name)).toContain('CONFIG_EXYNOS_S5E8535');
    expect(cg.getNodesInFile('drivers/soc/samsung/Makefile').map((n) => n.name)).toContain('CONFIG_EXYNOS_S5E8535');
    expect(cg.getNodesInFile('BUILD.bazel').map((n) => n.name)).toContain('s5e8535_gki');
    expect(cg.getNodesInFile('s5e8535_modules.bzl').map((n) => n.name)).toContain('register_s5e8535_modules');
    expect(cg.getNodesInFile('s5e8535_modules.bzl').map((n) => n.name)).toContain('mali_kbase');
    expect(cg.getNodesInFile('galaxy_ogki_defconfig').map((n) => n.name)).toContain('CONFIG_EXYNOS_S5E8535');
  });
});
