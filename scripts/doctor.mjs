import {parseDoctorArgs,runDoctor,formatDoctor,doctorUsage} from '../src/doctor.ts';

let options;
try {
  options=parseDoctorArgs(process.argv.slice(2));
  if(options.help)console.log(doctorUsage);
  else {
    const report=await runDoctor(process.cwd(),options);
    console.log(options.json?JSON.stringify(report,null,2):formatDoctor(report));
    process.exitCode=report.ok?0:1;
  }
}catch{
  // Do not echo malformed JSON, arguments, CDP exceptions or local credentials.
  const error={error:'自检参数或运行配置无效，或诊断未能完成；内部内容已省略。请检查配置并运行 --help。'};
  if(options?.json||process.argv.includes('--json'))console.log(JSON.stringify(error));else console.error(error.error);
  process.exitCode=2;
}
