import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';

describe('AOSP & Custom ROM tree extraction', () => {
  let dir: string;
  let cg: CodeGraph;

  const write = (rel: string, body: string) => {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-aosp-rom-'));

    write(
      'device/xiaomi/marble/AndroidProducts.mk',
      'PRODUCT_MAKEFILES := \\\n    $(LOCAL_DIR)/lineage_marble.mk\n'
    );
    write(
      'device/xiaomi/marble/device.mk',
      '$(call inherit-product, vendor/xiaomi/marble/marble-vendor.mk)\n' +
        'PRODUCT_SOONG_NAMESPACES += \\\n    device/xiaomi/marble\n' +
        'PRODUCT_PACKAGES += \\\n    libmarble_power \\\n    vendor.xiaomi.hardware.citsensorservice\n'
    );
    write(
      'device/xiaomi/marble/BoardConfig.mk',
      'BOARD_VENDOR_SEPOLICY_DIRS += device/xiaomi/marble/sepolicy/vendor\n' +
        'DEVICE_MANIFEST_FILE += device/xiaomi/marble/manifest.xml\n'
    );
    write(
      'device/xiaomi/marble/Android.bp',
      'soong_namespace {\n    imports: ["hardware/xiaomi"],\n}\n\n' +
        'cc_library_shared {\n    name: "libmarble_power",\n    vendor: true,\n    shared_libs: ["libbase", "libutils"],\n}\n'
    );
    write(
      'device/xiaomi/marble/manifest.xml',
      '<manifest version="2.0" type="device">\n' +
        '  <hal format="aidl">\n' +
        '    <name>android.hardware.power</name>\n' +
        '    <version>4</version>\n' +
        '    <interface>\n' +
        '      <name>IPower</name>\n' +
        '      <instance>default</instance>\n' +
        '    </interface>\n' +
        '  </hal>\n' +
        '</manifest>\n'
    );
    write(
      'device/xiaomi/marble/init.marble.rc',
      'import /vendor/etc/init/hw/init.qcom.rc\n\n' +
        'service vendor.power-hal-aidl /vendor/bin/hw/android.hardware.power-service\n' +
        '    class hal\n' +
        '    interface aidl android.hardware.power.IPower/default\n'
    );
    write(
      'device/xiaomi/marble/vendor.prop',
      'ro.vendor.marble.display=120hz\npersist.vendor.radio.enable=1\n'
    );
    write(
      'device/xiaomi/marble/sepolicy/vendor/hal_power.te',
      'type vendor_power_exec, exec_type, vendor_file_type, file_type;\n' +
        'hal_server_domain(hal_power_default, hal_power)\n'
    );
    write(
      'device/xiaomi/marble/sepolicy/vendor/file_contexts',
      '/vendor/bin/hw/android\\.hardware\\.power-service u:object_r:vendor_power_exec:s0\n'
    );
    write(
      'device/xiaomi/marble/proprietary-files.txt',
      '# Power\n-vendor/lib64/libmarble_power.so|abc123\n'
    );
    write(
      'device/xiaomi/marble/lineage.dependencies',
      '[\n  { "repository": "android_kernel_xiaomi_sm8450", "target_path": "kernel/xiaomi/sm8450" }\n]\n'
    );
    write(
      'device/xiaomi/marble/configs/power_config.json',
      '{\n  "soc": "sm8450",\n  "refreshRate": 120\n}\n'
    );
    write(
      'device/xiaomi/marble/configs/task_profiles.json',
      '{\n  "Profiles": [\n    { "Name": "HighPerformance", "Actions": [] }\n  ],\n  "Actions": [\n    { "Name": "SetClamps" }\n  ]\n}\n'
    );
    write(
      'device/xiaomi/marble/configs/audio/mixer_paths.xml',
      '<mixer>\n  <path name="speaker">\n    <ctl name="RX_MACRO RX0 MUX" value="AIF1_PB" />\n  </path>\n</mixer>\n'
    );

    cg = CodeGraph.initSync(dir);
    await cg.indexAll();
  });

  afterEach(() => {
    if (cg) cg.destroy();
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('indexes Makefiles, Android.bp, VINTF XML, init.rc, props, sepolicy, blobs, and JSON', () => {
    const files = new Set(cg.getFiles().map((f) => f.path));

    expect(files).toContain('device/xiaomi/marble/device.mk');
    expect(files).toContain('device/xiaomi/marble/BoardConfig.mk');
    expect(files).toContain('device/xiaomi/marble/Android.bp');
    expect(files).toContain('device/xiaomi/marble/manifest.xml');
    expect(files).toContain('device/xiaomi/marble/init.marble.rc');
    expect(files).toContain('device/xiaomi/marble/vendor.prop');
    expect(files).toContain('device/xiaomi/marble/sepolicy/vendor/hal_power.te');
    expect(files).toContain('device/xiaomi/marble/sepolicy/vendor/file_contexts');
    expect(files).toContain('device/xiaomi/marble/proprietary-files.txt');
    expect(files).toContain('device/xiaomi/marble/lineage.dependencies');
    expect(files).toContain('device/xiaomi/marble/configs/power_config.json');

    const deviceMkNodes = cg.getNodesInFile('device/xiaomi/marble/device.mk').map((n) => n.name);
    expect(deviceMkNodes).toContain('vendor/xiaomi/marble/marble-vendor.mk');
    expect(deviceMkNodes).toContain('PRODUCT_PACKAGES');
    expect(deviceMkNodes).toContain('PRODUCT_SOONG_NAMESPACES');

    const bpNodes = cg.getNodesInFile('device/xiaomi/marble/Android.bp').map((n) => n.name);
    expect(bpNodes).toContain('soong_namespace');
    expect(bpNodes).toContain('libmarble_power');

    const manifestNodes = cg.getNodesInFile('device/xiaomi/marble/manifest.xml').map((n) => n.name);
    expect(manifestNodes).toContain('android.hardware.power');

    const rcNodes = cg.getNodesInFile('device/xiaomi/marble/init.marble.rc').map((n) => n.name);
    expect(rcNodes).toContain('vendor.power-hal-aidl');

    const propNodes = cg.getNodesInFile('device/xiaomi/marble/vendor.prop').map((n) => n.name);
    expect(propNodes).toContain('ro.vendor.marble.display');

    const teNodes = cg.getNodesInFile('device/xiaomi/marble/sepolicy/vendor/hal_power.te').map((n) => n.name);
    expect(teNodes).toContain('vendor_power_exec');

    const depsNodes = cg.getNodesInFile('device/xiaomi/marble/lineage.dependencies').map((n) => n.name);
    expect(depsNodes).toContain('kernel/xiaomi/sm8450');

    const jsonNodes = cg.getNodesInFile('device/xiaomi/marble/configs/power_config.json').map((n) => n.name);
    expect(jsonNodes).toContain('soc');

    const taskNodes = cg.getNodesInFile('device/xiaomi/marble/configs/task_profiles.json').map((n) => n.name);
    expect(taskNodes).toContain('Profiles');
    expect(taskNodes).toContain('HighPerformance');
    expect(taskNodes).toContain('SetClamps');

    const mixerNodes = cg.getNodesInFile('device/xiaomi/marble/configs/audio/mixer_paths.xml').map((n) => n.name);
    expect(mixerNodes).toContain('speaker');
    expect(mixerNodes).toContain('RX_MACRO RX0 MUX');
  });
});
