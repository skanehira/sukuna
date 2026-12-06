import type { AnthyModule } from "./anthy/anthy.mjs";
import type { AnthyContext, AnthyPort, AnthySegment } from "./anthy-port";

export type LearningFile = { name: string; content: Uint8Array };
export type AnthyRuntime = { port: AnthyPort; learningFiles(): LearningFile[] };

export const learningFileNames = ["last-record1_default.utf8", "last-record2_default.utf8"];
const home = "/home/sukuna";
const learningDir = `${home}/.config/anthy`;
const dictionaryDir = "/usr/share/anthy-unicode";
const dictionaryPath = `${dictionaryDir}/anthy.dic`;
const utf8Encoding = 2;

function createPort(module: AnthyModule): AnthyPort {
  const stat = module._malloc(8);
  const segmentText = (context: number, segment: number, candidate: number) => {
    const size = module._anthy_get_segment(context, segment, candidate, 0, 0) + 1;
    const buffer = module._malloc(size);
    module._anthy_get_segment(context, segment, candidate, buffer, size);
    const text = module.UTF8ToString(buffer);
    module._free(buffer);
    return text;
  };
  const readSegments = (context: number): AnthySegment[] => {
    module._anthy_get_stat(context, stat);
    const count = module.HEAP32[stat >> 2];
    return Array.from({ length: count }, (_, segment) => {
      module._anthy_get_segment_stat(context, segment, stat);
      const candidates = module.HEAP32[stat >> 2];
      const length = module.HEAP32[(stat >> 2) + 1];
      return {
        candidates: Array.from({ length: candidates }, (_, candidate) =>
          segmentText(context, segment, candidate),
        ),
        length,
      };
    });
  };
  return {
    createContext(): AnthyContext {
      const context = module._anthy_create_context();
      module._anthy_context_set_encoding(context, utf8Encoding);
      return {
        convert(reading) {
          const size = module.lengthBytesUTF8(reading) + 1;
          const text = module._malloc(size);
          module.stringToUTF8(reading, text, size);
          module._anthy_set_string(context, text);
          module._free(text);
          return readSegments(context);
        },
        resize(segment, delta) {
          module._anthy_resize_segment(context, segment, delta);
          return readSegments(context);
        },
        commit(choices) {
          choices.forEach((choice, segment) =>
            module._anthy_commit_segment(context, segment, choice),
          );
        },
        release() {
          module._anthy_release_context(context);
        },
      };
    },
  };
}

export async function loadAnthyWasm(
  dictionary: Uint8Array,
  learning: readonly LearningFile[],
): Promise<AnthyRuntime> {
  const { default: createAnthy } = await import("./anthy/anthy.mjs");
  const module = await createAnthy({
    preRun: [
      (instance) => {
        instance.ENV.HOME = home;
        instance.ENV.XDG_CONFIG_HOME = `${home}/.config`;
      },
    ],
    print: () => {},
    printErr: () => {},
  });
  module.FS.mkdirTree(dictionaryDir);
  module.FS.writeFile(dictionaryPath, dictionary);
  module.FS.mkdirTree("/etc");
  module.FS.writeFile(
    "/etc/anthy-unicode.conf",
    `ANTHYDIR ${dictionaryDir}/\nDIC_FILE ${dictionaryPath}\n`,
  );
  module.FS.mkdirTree(learningDir);
  for (const file of learning) module.FS.writeFile(`${learningDir}/${file.name}`, file.content);
  const status = module._anthy_init();
  module.FS.unlink(dictionaryPath);
  if (status !== 0) throw new Error("日本語入力を準備できませんでした");
  return {
    port: createPort(module),
    learningFiles() {
      return learningFileNames.flatMap((name) => {
        try {
          return [{ name, content: module.FS.readFile(`${learningDir}/${name}`) }];
        } catch {
          return [];
        }
      });
    },
  };
}
