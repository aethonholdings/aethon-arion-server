/**
 * Writes the server's OpenAPI description to swagger/open-api.json without starting the HTTP listener. The analyst
 * and the node keep copies of it (their API clients resolve operation ids from it).
 *
 * Usage: npx ts-node -r tsconfig-paths/register scripts/write-openapi.ts (needs the database of env/environment.ts)
 */
import { NestFactory } from "@nestjs/core";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import * as fs from "fs";
import { RootModule } from "../src/modules/root/root.module";

async function main() {
    const app = await NestFactory.create(RootModule, { logger: ["error"] });
    app.setGlobalPrefix("arion");
    const config = new DocumentBuilder().setTitle("Arion").setDescription("The Arion API description").setVersion("0.1");
    for (const tag of ["SimSet", "SimConfig", "OrgConfig", "Result", "StateSpace", "OptimiserState", "OpenAPI", "Auth", "Run", "Progress", "Fleet", "Node"]) config.addTag(tag);
    const document = SwaggerModule.createDocument(app, config.addBearerAuth().build());
    fs.writeFileSync("./swagger/open-api.json", JSON.stringify(document));
    console.log(`swagger/open-api.json: ${Object.keys(document.paths).length} paths`);
    await app.close();
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
